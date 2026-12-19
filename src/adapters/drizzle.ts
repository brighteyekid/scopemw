import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  getScopeContext,
  isInternalRlsBypass,
  requireTenantId,
  unsafeBypass,
  withInternalRlsBypass,
  withScope,
  withTenant,
} from '../context.js';
import {
  CrossTenantSpoofError,
  MissingScopeContextError,
  PolicyDeniedError,
  RawQueryBlockedError,
} from '../errors.js';
import {
  PG_SETTING_NAME_RE,
  assertBypassAllowed,
  assertOwnership,
  collectForeignKeyRefs,
  findUndeclaredScalarFkFields,
  guardMutationData,
  guardWriteData,
  inspectWhereForSpoofing,
  isActorScoped,
  isPlainObject,
  resolveEffectiveMode,
  resolveScopeConfig,
  wrapWhereStrict,
} from '../guard.js';
import type {
  BypassMeta,
  DrizzleLikeDb,
  DrizzleOperators,
  DrizzleScopeConfig,
  ResolvedScopeConfig,
  TenantContext,
  ViolationEvent,
} from '../types.js';

export { getScopeContext, requireTenantId, unsafeBypass, withScope, withTenant };
export type { DrizzleOperators, DrizzleScopeConfig };

const READ_BUILDER_METHODS = new Set(['select', 'selectDistinct']);
const GUARDED_DB_METHODS = new Set(['select', 'selectDistinct', 'insert', 'update', 'delete']);
const RAW_DB_METHODS = new Set(['execute', 'run']);
const SYNC_TERMINAL_METHODS = new Set(['all', 'get', 'values', 'execute']);
const MUTATION_EXEC_TERMINALS = new Set(['then', 'run', 'execute', 'all', 'get', 'values', 'prepare']);
const ON_JOIN_METHODS = new Set(['innerJoin', 'leftJoin', 'rightJoin', 'fullJoin']);
const RIGHT_EXPOSING_JOINS = new Set(['rightJoin', 'fullJoin']);
const DRIZZLE_NAME_SYM = Symbol.for('drizzle:Name');

let cachedAutoOps: DrizzleOperators | null | undefined;

function tryAutoResolveDrizzleOperators(): DrizzleOperators | undefined {
  if (cachedAutoOps !== undefined) return cachedAutoOps ?? undefined;
  if (
    typeof createRequire === 'function' &&
    typeof process !== 'undefined' &&
    typeof process.cwd === 'function'
  ) {
    try {
      const req = createRequire(join(process.cwd(), 'package.json'));
      const mod = req('drizzle-orm') as Partial<DrizzleOperators> | undefined;
      if (typeof mod?.eq === 'function' && typeof mod?.and === 'function') {
        cachedAutoOps = { eq: mod.eq, and: mod.and };
        return cachedAutoOps;
      }
    } catch {
      // Host runtime does not expose CJS require for drizzle-orm (e.g., Edge/bundler)
    }
  }
  cachedAutoOps = null;
  return undefined;
}

function getDrizzleTableName(table: unknown): string | undefined {
  if (!table || typeof table !== 'object') return undefined;
  const t = table as Record<PropertyKey, unknown>;
  const symName = t[DRIZZLE_NAME_SYM];
  if (typeof symName === 'string' && symName.length > 0) return symName;
  const meta = t._ as Record<string, unknown> | undefined;
  if (typeof meta?.name === 'string' && meta.name.length > 0) return meta.name;
  return undefined;
}

function resolveOpConfig(
  tableName: string | undefined,
  resolved: ResolvedScopeConfig,
  operation?: string
): ResolvedScopeConfig {
  const mode = resolveEffectiveMode(tableName, resolved, operation);
  return mode === resolved.mode ? resolved : { ...resolved, mode };
}

export interface ScopedTableHelper {
  readonly table: unknown;
  readonly tenantField: string;
  readonly tenantId: string;
  where: (extra?: Record<string, unknown>) => Record<string, unknown>;
  insert: <T>(values: T) => T;
  assertRows: <T>(rows: T) => T;
  eq: () => unknown;
}

export type ScopedDrizzleDb<T extends DrizzleLikeDb> = T & {
  scoped: (table: unknown) => ScopedTableHelper;
};

function emitViolation(
  config: ResolvedScopeConfig,
  event: Omit<ViolationEvent, 'mode' | 'stack'>
): ViolationEvent {
  const full: ViolationEvent = {
    ...event,
    mode: config.mode,
    stack: new Error().stack,
  };
  config.onViolation?.(full);
  return full;
}

function checkPolicySync(
  opConfig: ResolvedScopeConfig,
  ctx: TenantContext,
  model: string | undefined,
  operation: string,
  args?: unknown
): void {
  if (!opConfig.authorize) return;
  const res = opConfig.authorize({ ctx, model, operation, args });
  if (res && typeof (res as PromiseLike<boolean>).then === 'function') {
    throw new PolicyDeniedError(
      'Async authorize() is not supported inside synchronous Drizzle query builders; provide a synchronous authorize predicate for Drizzle.',
      { model, operation, expectedTenantId: ctx.tenantId }
    );
  }
  if (!res) {
    const event = emitViolation(opConfig, {
      code: 'POLICY_DENIED',
      model,
      operation,
      expectedTenantId: ctx.tenantId,
      message: `Access denied by authorize policy for Drizzle ${operation}().`,
    });
    if (opConfig.mode === 'enforce') {
      throw new PolicyDeniedError(event.message, {
        model,
        operation,
        expectedTenantId: ctx.tenantId,
      });
    }
  }
}

function resolveActorScope(
  tableName: string | undefined,
  opConfig: ResolvedScopeConfig,
  ctx: TenantContext,
  operation: string
): { field: string; id: string } | undefined {
  if (!isActorScoped(tableName, opConfig, ctx) || !opConfig.actorField) return undefined;
  if (!ctx.actorId) {
    const event = emitViolation(opConfig, {
      code: 'MISSING_CONTEXT',
      model: tableName,
      operation,
      expectedTenantId: ctx.tenantId,
      message: `Missing required actorId for "${opConfig.actorField}" in Drizzle ${operation}(). Pass actorId via withScope().`,
    });
    if (opConfig.mode === 'enforce') {
      throw new MissingScopeContextError(event.message, { model: tableName, operation });
    }
    return undefined;
  }
  return { field: opConfig.actorField, id: ctx.actorId };
}

function guardDrizzleForeignKeys(
  payload: unknown,
  opConfig: ResolvedScopeConfig,
  tenantId: string,
  operation: string,
  model?: string
): void {
  if (opConfig.strictForeignKeys) {
    const undeclared = findUndeclaredScalarFkFields(payload, opConfig, opConfig.maxDepth);
    for (let i = 0; i < undeclared.length; i++) {
      const u = undeclared[i]!;
      const event = emitViolation(opConfig, {
        code: 'CROSS_TENANT_SPOOF',
        model,
        operation,
        expectedTenantId: tenantId,
        attemptedTenantId: u.value,
        message: `Undeclared raw scalar foreign key "${u.field}" is blocked under strictForeignKeys on Drizzle ${operation}().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new CrossTenantSpoofError(event.message, {
          model,
          operation,
          expectedTenantId: tenantId,
          attemptedTenantId: u.value,
        });
      }
    }
  }
  const refs = collectForeignKeyRefs(payload, opConfig.foreignKeyMap, opConfig.maxDepth);
  if (refs.length === 0) return;
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    const msg =
      ref.rule.mode === 'verify'
        ? `Raw scalar foreign key "${ref.field}" cannot run async mode: "verify" inside synchronous Drizzle builders; use mode: "reject", composite FKs, or withDrizzleRls().`
        : `Raw scalar foreign key "${ref.field}" is blocked on Drizzle ${operation}().`;
    const event = emitViolation(opConfig, {
      code: 'CROSS_TENANT_SPOOF',
      model,
      operation,
      expectedTenantId: tenantId,
      attemptedTenantId: ref.value,
      message: msg,
    });
    if (opConfig.mode === 'enforce') {
      throw new CrossTenantSpoofError(event.message, {
        model,
        operation,
        expectedTenantId: tenantId,
        attemptedTenantId: ref.value,
      });
    }
  }
}

function buildTableTenantCond(
  table: unknown,
  resolved: ResolvedScopeConfig,
  operators: DrizzleOperators,
  tenantId: string,
  secondaryId: string | undefined,
  actorField?: string,
  actorId?: string,
  requireActorCol = false
): unknown {
  const tbl = table as Record<string, unknown> | undefined;
  const tenantCol = tbl?.[resolved.tenantField];
  if (!tenantCol) return undefined;

  const parts: unknown[] = [operators.eq(tenantCol, tenantId)];

  if (resolved.secondaryTenantField && secondaryId) {
    const secondaryCol = tbl?.[resolved.secondaryTenantField];
    if (secondaryCol) parts.push(operators.eq(secondaryCol, secondaryId));
  }

  if (actorField && actorId) {
    const actorCol = tbl?.[actorField];
    if (actorCol) {
      parts.push(operators.eq(actorCol, actorId));
    } else if (requireActorCol) {
      return undefined;
    }
  }

  return parts.length > 1 ? operators.and(...parts) : parts[0];
}

function verifyResolvedRows(
  rows: unknown,
  resolved: ResolvedScopeConfig,
  operation: string,
  requireTenantField: boolean,
  actor?: { field: string; id: string }
): unknown {
  const ctx = getScopeContext();
  if (!ctx?.bypass && ctx?.tenantId) {
    assertOwnership(rows, resolved.tenantField, ctx.tenantId, {
      maxDepth: resolved.maxDepth,
      mode: resolved.mode,
      operation,
      secondaryTenantField: resolved.secondaryTenantField,
      secondaryTenantId: ctx.secondaryTenantId,
      requireTenantField,
      onViolation: resolved.onViolation,
    });
    if (actor) {
      assertOwnership(rows, actor.field, actor.id, {
        maxDepth: resolved.maxDepth,
        mode: resolved.mode,
        operation,
        requireTenantField,
        onViolation: resolved.onViolation,
      });
    }
  }
  return rows;
}

interface SelectGuardState {
  readonly baseResolved: ResolvedScopeConfig;
  resolved: ResolvedScopeConfig;
  readonly ctx: TenantContext;
  readonly operation: string;
  readonly operators: DrizzleOperators | undefined;
  readonly tenantId: string;
  readonly secondaryId: string | undefined;
  actor: { field: string; id: string } | undefined;
  tenantCond: unknown;
  whereApplied: boolean;
  readonly missingContext?: boolean;
}

function wrapSelectBuilder(builder: unknown, state: SelectGuardState): unknown {
  if (!builder || (typeof builder !== 'object' && typeof builder !== 'function')) {
    return builder;
  }

  const applyMissingWhere = (target: Record<string, unknown>): Record<string, unknown> => {
    if (
      state.operators &&
      state.tenantCond !== undefined &&
      !state.whereApplied &&
      state.resolved.mode === 'enforce' &&
      typeof target.where === 'function'
    ) {
      state.whereApplied = true;
      const scoped = (target.where as (c: unknown) => unknown).call(target, state.tenantCond);
      if (scoped && (typeof scoped === 'object' || typeof scoped === 'function')) {
        return scoped as Record<string, unknown>;
      }
    }
    return target;
  };

  return new Proxy(builder as Record<string, unknown>, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);

      if (prop === 'from' && typeof val === 'function') {
        return (table: unknown, ...rest: unknown[]) => {
          const tableName = getDrizzleTableName(table);
          state.resolved = resolveOpConfig(tableName, state.baseResolved, state.operation);
          if (state.missingContext) {
            const event = emitViolation(state.resolved, {
              code: 'MISSING_CONTEXT',
              model: tableName,
              operation: state.operation,
              message: `Missing tenant context for Drizzle db.${state.operation}().from(${tableName ?? 'table'}). Wrap execution in withTenant().`,
            });
            if (state.resolved.mode === 'enforce') {
              throw new MissingScopeContextError(event.message, {
                model: tableName,
                operation: state.operation,
              });
            }
            const next = (val as (...a: unknown[]) => unknown).call(target, table, ...rest);
            return wrapSelectBuilder(next, state);
          }
          checkPolicySync(state.resolved, state.ctx, tableName, state.operation);
          state.actor = resolveActorScope(tableName, state.resolved, state.ctx, state.operation);
          if (state.operators && state.resolved.mode === 'enforce') {
            state.tenantCond = buildTableTenantCond(
              table,
              state.resolved,
              state.operators,
              state.tenantId,
              state.secondaryId,
              state.actor?.field,
              state.actor?.id
            );
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, table, ...rest);
          return wrapSelectBuilder(next, state);
        };
      }

      if (typeof prop === 'string' && ON_JOIN_METHODS.has(prop) && typeof val === 'function') {
        return (joinedTable: unknown, onCond?: unknown, ...rest: unknown[]) => {
          let nextOn = onCond;
          const joinName = getDrizzleTableName(joinedTable);
          const joinConfig = resolveOpConfig(joinName, state.baseResolved, prop);
          if (state.missingContext) {
            if (joinConfig.mode === 'enforce') {
              const event = emitViolation(joinConfig, {
                code: 'MISSING_CONTEXT',
                model: joinName,
                operation: prop,
                message: `Missing tenant context for Drizzle ${prop}(${joinName ?? 'table'}). Wrap execution in withTenant().`,
              });
              throw new MissingScopeContextError(event.message, {
                model: joinName,
                operation: prop,
              });
            }
          } else {
            checkPolicySync(joinConfig, state.ctx, joinName, prop);
            if (state.operators && joinConfig.mode === 'enforce') {
              const joinActor = resolveActorScope(joinName, joinConfig, state.ctx, prop);
              const joinCond = buildTableTenantCond(
                joinedTable,
                joinConfig,
                state.operators,
                state.tenantId,
                state.secondaryId,
                joinActor?.field,
                joinActor?.id
              );
              if (joinCond !== undefined) {
                nextOn = onCond !== undefined ? state.operators.and(onCond, joinCond) : joinCond;
                if (RIGHT_EXPOSING_JOINS.has(prop)) {
                  state.tenantCond =
                    state.tenantCond !== undefined
                      ? state.operators.and(state.tenantCond, joinCond)
                      : joinCond;
                }
              }
            }
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, joinedTable, nextOn, ...rest);
          return wrapSelectBuilder(next, state);
        };
      }

      if (prop === 'crossJoin' && typeof val === 'function') {
        return (joinedTable: unknown, ...rest: unknown[]) => {
          const joinName = getDrizzleTableName(joinedTable);
          const joinConfig = resolveOpConfig(joinName, state.baseResolved, 'crossJoin');
          if (state.missingContext) {
            if (joinConfig.mode === 'enforce') {
              const event = emitViolation(joinConfig, {
                code: 'MISSING_CONTEXT',
                model: joinName,
                operation: 'crossJoin',
                message: `Missing tenant context for Drizzle crossJoin(${joinName ?? 'table'}). Wrap execution in withTenant().`,
              });
              throw new MissingScopeContextError(event.message, {
                model: joinName,
                operation: 'crossJoin',
              });
            }
          } else {
            checkPolicySync(joinConfig, state.ctx, joinName, 'crossJoin');
            if (state.operators && joinConfig.mode === 'enforce') {
              const joinActor = resolveActorScope(joinName, joinConfig, state.ctx, 'crossJoin');
              const joinCond = buildTableTenantCond(
                joinedTable,
                joinConfig,
                state.operators,
                state.tenantId,
                state.secondaryId,
                joinActor?.field,
                joinActor?.id
              );
              if (joinCond !== undefined) {
                state.tenantCond =
                  state.tenantCond !== undefined
                    ? state.operators.and(state.tenantCond, joinCond)
                    : joinCond;
              }
            }
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, joinedTable, ...rest);
          return wrapSelectBuilder(next, state);
        };
      }

      if (prop === 'where' && typeof val === 'function') {
        return (userCond?: unknown, ...rest: unknown[]) => {
          if (
            state.operators &&
            state.tenantCond !== undefined &&
            state.resolved.mode === 'enforce'
          ) {
            state.whereApplied = true;
            const combined =
              userCond !== undefined
                ? state.operators.and(userCond, state.tenantCond)
                : state.tenantCond;
            const next = (val as (...a: unknown[]) => unknown).call(target, combined, ...rest);
            return wrapSelectBuilder(next, state);
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, userCond, ...rest);
          return wrapSelectBuilder(next, state);
        };
      }

      if (prop === 'then' && typeof val === 'function') {
        return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
          const execTarget = applyMissingWhere(target);
          const execThen =
            typeof execTarget.then === 'function'
              ? (execTarget.then as (...a: unknown[]) => unknown).bind(execTarget)
              : (val as (...a: unknown[]) => unknown).bind(execTarget);
          const requireField = state.tenantCond === undefined;
          const verified = new Promise<unknown>((resolve, reject) => {
            execThen(
              (rows: unknown) => {
                try {
                  resolve(
                    verifyResolvedRows(rows, state.resolved, state.operation, requireField, state.actor)
                  );
                } catch (err) {
                  reject(err);
                }
              },
              reject
            );
          });
          return verified.then(onFulfilled, onRejected);
        };
      }

      if (prop === 'prepare' && typeof val === 'function') {
        return (...args: unknown[]) => {
          const execTarget = applyMissingWhere(target);
          const execFn =
            typeof execTarget.prepare === 'function'
              ? (execTarget.prepare as (...a: unknown[]) => unknown)
              : (val as (...a: unknown[]) => unknown);
          const prepared = execFn.apply(execTarget, args);
          return wrapSelectBuilder(prepared, state);
        };
      }

      if (typeof prop === 'string' && SYNC_TERMINAL_METHODS.has(prop) && typeof val === 'function') {
        return (...args: unknown[]) => {
          const execTarget = applyMissingWhere(target);
          const execFn =
            typeof execTarget[prop] === 'function'
              ? (execTarget[prop] as (...a: unknown[]) => unknown)
              : (val as (...a: unknown[]) => unknown);
          const rows = execFn.apply(execTarget, args);
          const requireField = state.tenantCond === undefined;
          if (rows && typeof (rows as PromiseLike<unknown>).then === 'function') {
            return (rows as Promise<unknown>).then((r) =>
              verifyResolvedRows(r, state.resolved, state.operation, requireField, state.actor)
            );
          }
          return verifyResolvedRows(rows, state.resolved, state.operation, requireField, state.actor);
        };
      }

      if (typeof val === 'function') {
        return (...args: unknown[]) => {
          const next = (val as (...a: unknown[]) => unknown).apply(target, args);
          return wrapSelectBuilder(next, state);
        };
      }

      return val;
    },
  });
}

interface InsertGuardState {
  readonly table: unknown;
  readonly tableName: string | undefined;
  readonly baseResolved: ResolvedScopeConfig;
  readonly resolved: ResolvedScopeConfig;
  readonly operators: DrizzleOperators | undefined;
  readonly tenantId: string;
  readonly secondaryId: string | undefined;
  readonly actor: { field: string; id: string } | undefined;
}

function wrapInsertBuilder(builder: unknown, state: InsertGuardState): unknown {
  if (!builder || (typeof builder !== 'object' && typeof builder !== 'function')) {
    return builder;
  }

  return new Proxy(builder as Record<string, unknown>, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);

      if (prop === 'values' && typeof val === 'function') {
        return (payload: unknown, ...rest: unknown[]) => {
          guardDrizzleForeignKeys(payload, state.resolved, state.tenantId, 'insert.values', state.tableName);
          let guardedPayload = guardWriteData(
            payload,
            state.resolved.tenantField,
            state.tenantId,
            {
              secondaryTenantField: state.resolved.secondaryTenantField,
              secondaryTenantId: state.secondaryId,
              mode: state.resolved.mode,
              model: state.tableName,
              operation: 'insert.values',
              onViolation: state.resolved.onViolation,
            }
          );
          if (state.actor) {
            guardedPayload = guardWriteData(guardedPayload, state.actor.field, state.actor.id, {
              mode: state.resolved.mode,
              model: state.tableName,
              operation: 'insert.values',
              onViolation: state.resolved.onViolation,
            });
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, guardedPayload, ...rest);
          return wrapInsertBuilder(next, state);
        };
      }

      if (prop === 'onConflictDoUpdate' && typeof val === 'function') {
        return (conflictConfig: unknown, ...rest: unknown[]) => {
          const conflictOpConfig = resolveOpConfig(
            state.tableName,
            state.baseResolved,
            'insert.onConflictDoUpdate'
          );
          let guardedSet: unknown;
          if (isPlainObject(conflictConfig) && conflictConfig.set !== undefined) {
            guardDrizzleForeignKeys(
              conflictConfig.set,
              conflictOpConfig,
              state.tenantId,
              'insert.onConflictDoUpdate',
              state.tableName
            );
            guardedSet = guardMutationData(
              conflictConfig.set,
              conflictOpConfig.tenantField,
              state.tenantId,
              {
                secondaryTenantField: conflictOpConfig.secondaryTenantField,
                secondaryTenantId: state.secondaryId,
                mode: conflictOpConfig.mode,
                model: state.tableName,
                operation: 'insert.onConflictDoUpdate',
                onViolation: conflictOpConfig.onViolation,
              }
            );
            if (state.actor) {
              guardedSet = guardMutationData(guardedSet, state.actor.field, state.actor.id, {
                mode: conflictOpConfig.mode,
                model: state.tableName,
                operation: 'insert.onConflictDoUpdate',
                onViolation: conflictOpConfig.onViolation,
              });
            }
          }

          if (!state.operators) {
            const event = emitViolation(conflictOpConfig, {
              code: 'RAW_QUERY_BLOCKED',
              model: state.tableName,
              operation: 'insert.onConflictDoUpdate',
              expectedTenantId: state.tenantId,
              message:
                'Drizzle insert().onConflictDoUpdate() is blocked without SQL-level tenant filtering. Pass { drizzleOperators: { eq, and } } to createScopedDrizzle() for automatic setWhere injection, or wrap intentional cross-tenant upserts in unsafeBypass().',
            });
            if (conflictOpConfig.mode === 'enforce') {
              throw new RawQueryBlockedError('insert.onConflictDoUpdate', event.message, {
                expectedTenantId: state.tenantId,
              });
            }
            const next = (val as (...a: unknown[]) => unknown).call(target, conflictConfig, ...rest);
            return wrapInsertBuilder(next, state);
          }

          const tenantCond = buildTableTenantCond(
            state.table,
            conflictOpConfig,
            state.operators,
            state.tenantId,
            state.secondaryId,
            state.actor?.field,
            state.actor?.id,
            Boolean(state.actor)
          );
          if (tenantCond === undefined) {
            const event = emitViolation(conflictOpConfig, {
              code: 'MISSING_CONTEXT',
              model: state.tableName,
              operation: 'insert.onConflictDoUpdate',
              expectedTenantId: state.tenantId,
              message: `Drizzle table passed to db.insert().onConflictDoUpdate() is missing required scope column.`,
            });
            if (conflictOpConfig.mode === 'enforce') {
              throw new MissingScopeContextError(event.message, {
                model: state.tableName,
                operation: 'insert.onConflictDoUpdate',
              });
            }
            const next = (val as (...a: unknown[]) => unknown).call(target, conflictConfig, ...rest);
            return wrapInsertBuilder(next, state);
          }

          let nextConfig = conflictConfig;
          if (conflictOpConfig.mode === 'enforce' && isPlainObject(conflictConfig)) {
            nextConfig = {
              ...conflictConfig,
              ...(guardedSet !== undefined ? { set: guardedSet } : {}),
              setWhere:
                conflictConfig.setWhere !== undefined
                  ? state.operators.and(conflictConfig.setWhere, tenantCond)
                  : tenantCond,
            };
          }

          const next = (val as (...a: unknown[]) => unknown).call(target, nextConfig, ...rest);
          return wrapInsertBuilder(next, state);
        };
      }

      if (typeof val === 'function') {
        return (...args: unknown[]) => {
          const next = (val as (...a: unknown[]) => unknown).apply(target, args);
          return next === target ? receiver : next;
        };
      }

      return val;
    },
  });
}

interface MutationGuardState {
  readonly op: 'update' | 'delete';
  readonly tableName: string | undefined;
  readonly resolved: ResolvedScopeConfig;
  readonly tenantId: string;
  readonly secondaryId: string | undefined;
  readonly actor: { field: string; id: string } | undefined;
  readonly and: DrizzleOperators['and'];
  readonly tenantCond: unknown;
  whereApplied: boolean;
}

function wrapMutationBuilder(builder: unknown, state: MutationGuardState): unknown {
  if (!builder || (typeof builder !== 'object' && typeof builder !== 'function')) {
    return builder;
  }

  return new Proxy(builder as Record<string, unknown>, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);

      if (state.op === 'update' && prop === 'set' && typeof val === 'function') {
        return (values: unknown, ...rest: unknown[]) => {
          guardDrizzleForeignKeys(values, state.resolved, state.tenantId, 'update.set', state.tableName);
          let guardedValues = guardMutationData(
            values,
            state.resolved.tenantField,
            state.tenantId,
            {
              secondaryTenantField: state.resolved.secondaryTenantField,
              secondaryTenantId: state.secondaryId,
              mode: state.resolved.mode,
              model: state.tableName,
              operation: 'update.set',
              onViolation: state.resolved.onViolation,
            }
          );
          if (state.actor) {
            guardedValues = guardMutationData(guardedValues, state.actor.field, state.actor.id, {
              mode: state.resolved.mode,
              model: state.tableName,
              operation: 'update.set',
              onViolation: state.resolved.onViolation,
            });
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, guardedValues, ...rest);
          return wrapMutationBuilder(next, state);
        };
      }

      if (prop === 'where' && typeof val === 'function') {
        return (userCond?: unknown, ...rest: unknown[]) => {
          state.whereApplied = true;
          const combined =
            userCond !== undefined ? state.and(userCond, state.tenantCond) : state.tenantCond;
          const next = (val as (...a: unknown[]) => unknown).call(target, combined, ...rest);
          return wrapMutationBuilder(next, state);
        };
      }

      if (
        typeof prop === 'string' &&
        MUTATION_EXEC_TERMINALS.has(prop) &&
        typeof val === 'function'
      ) {
        return (...args: unknown[]) => {
          let execTarget = target;
          if (!state.whereApplied && typeof target.where === 'function') {
            state.whereApplied = true;
            const scoped = (target.where as (c: unknown) => unknown).call(target, state.tenantCond);
            if (scoped && (typeof scoped === 'object' || typeof scoped === 'function')) {
              execTarget = scoped as Record<string, unknown>;
            }
          }
          const execFn = execTarget[prop];
          if (typeof execFn === 'function') {
            return (execFn as (...a: unknown[]) => unknown).apply(execTarget, args);
          }
          return (val as (...a: unknown[]) => unknown).apply(execTarget, args);
        };
      }

      if (typeof val === 'function') {
        return (...args: unknown[]) => {
          const next = (val as (...a: unknown[]) => unknown).apply(target, args);
          return wrapMutationBuilder(next, state);
        };
      }

      return val;
    },
  });
}

function wrapShadowUpdateBuilder(
  builder: unknown,
  resolved: ResolvedScopeConfig,
  tenantId: string,
  secondaryId: string | undefined,
  actor?: { field: string; id: string },
  tableName?: string
): unknown {
  if (!builder || (typeof builder !== 'object' && typeof builder !== 'function')) {
    return builder;
  }
  return new Proxy(builder as Record<string, unknown>, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (prop === 'set' && typeof val === 'function') {
        return (values: unknown, ...rest: unknown[]) => {
          guardDrizzleForeignKeys(values, resolved, tenantId, 'update.set', tableName);
          guardMutationData(values, resolved.tenantField, tenantId, {
            secondaryTenantField: resolved.secondaryTenantField,
            secondaryTenantId: secondaryId,
            mode: 'shadow',
            model: tableName,
            operation: 'update.set',
            onViolation: resolved.onViolation,
          });
          if (actor) {
            guardMutationData(values, actor.field, actor.id, {
              mode: 'shadow',
              model: tableName,
              operation: 'update.set',
              onViolation: resolved.onViolation,
            });
          }
          const next = (val as (...a: unknown[]) => unknown).call(target, values, ...rest);
          return wrapShadowUpdateBuilder(next, resolved, tenantId, secondaryId, actor, tableName);
        };
      }
      if (typeof val === 'function') {
        return (...args: unknown[]) => {
          const next = (val as (...a: unknown[]) => unknown).apply(target, args);
          return next === target ? receiver : next;
        };
      }
      return val;
    },
  });
}

export function createScopedDrizzle<T extends DrizzleLikeDb>(
  db: T,
  config: DrizzleScopeConfig = {}
): ScopedDrizzleDb<T> {
  const resolved = resolveScopeConfig(config);
  const operators: DrizzleOperators | undefined =
    config.drizzleOperators === false
      ? undefined
      : (config.drizzleOperators ?? tryAutoResolveDrizzleOperators());
  const notifiedBypasses = new WeakSet<BypassMeta>();

  const notifyBypassOnce = (meta: BypassMeta): void => {
    if (!resolved.onBypass || notifiedBypasses.has(meta)) return;
    notifiedBypasses.add(meta);
    resolved.onBypass(meta);
  };

  const enforceSecondaryIfRequired = (
    ctx: TenantContext | undefined,
    opConfig: ResolvedScopeConfig,
    operation: string
  ): void => {
    if (opConfig.secondaryTenantField && ctx && !ctx.secondaryTenantId) {
      const event = emitViolation(opConfig, {
        code: 'MISSING_CONTEXT',
        operation,
        expectedTenantId: ctx.tenantId,
        message: `Missing required secondary tenant context "${opConfig.secondaryTenantField}" for ${operation}(). Pass secondaryTenantId via withScope().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new MissingScopeContextError(event.message, { operation });
      }
    }
  };

  const scopedHelper = (table: unknown): ScopedTableHelper => {
    const tableName = getDrizzleTableName(table);
    const opConfig = resolveOpConfig(tableName, resolved, 'scoped');
    const ctx = getScopeContext();
    if (ctx?.bypass) {
      assertBypassAllowed(ctx.bypass, resolved, 'scoped');
      notifyBypassOnce(ctx.bypass);
    } else if (!ctx || ctx.tenantId.length === 0) {
      const event = emitViolation(opConfig, {
        code: 'MISSING_CONTEXT',
        model: tableName,
        operation: 'scoped',
        message: 'Missing tenant context for db.scoped(table). Wrap execution in withTenant().',
      });
      if (opConfig.mode === 'enforce') {
        throw new MissingScopeContextError(event.message, { model: tableName, operation: 'scoped' });
      }
    } else {
      enforceSecondaryIfRequired(ctx, opConfig, 'scoped');
    }

    const tenantId = ctx?.tenantId ?? '';
    const secondaryId = ctx?.secondaryTenantId;
    const actor = ctx && !ctx.bypass ? resolveActorScope(tableName, opConfig, ctx, 'scoped') : undefined;

    return {
      table,
      tenantField: opConfig.tenantField,
      tenantId,
      where(extra?: Record<string, unknown>): Record<string, unknown> {
        if (ctx?.bypass) {
          notifyBypassOnce(ctx.bypass);
          return extra ? { ...extra } : {};
        }
        if (extra !== undefined) {
          const spoof = inspectWhereForSpoofing(
            extra,
            opConfig.tenantField,
            tenantId,
            opConfig.maxDepth,
            opConfig.secondaryTenantField,
            secondaryId
          );
          if (spoof.spoofed) {
            const event = emitViolation(opConfig, {
              code: 'CROSS_TENANT_SPOOF',
              model: tableName,
              operation: 'scoped.where',
              expectedTenantId: tenantId,
              attemptedTenantId: spoof.attemptedTenantId,
              message: spoof.reason ?? 'Cross-tenant spoof in Drizzle scoped.where().',
            });
            if (opConfig.mode === 'enforce') {
              throw new CrossTenantSpoofError(event.message, {
                model: tableName,
                operation: 'scoped.where',
                expectedTenantId: tenantId,
                attemptedTenantId: spoof.attemptedTenantId,
              });
            }
            return { ...extra };
          }
        }
        if (opConfig.mode === 'shadow') {
          return extra ? { ...extra } : {};
        }
        return wrapWhereStrict(
          extra,
          opConfig.tenantField,
          tenantId,
          opConfig.secondaryTenantField,
          secondaryId
        );
      },
      insert<V>(values: V): V {
        if (ctx?.bypass) {
          notifyBypassOnce(ctx.bypass);
          return values;
        }
        guardDrizzleForeignKeys(values, opConfig, tenantId, 'scoped.insert', tableName);
        let guarded = guardWriteData(values, opConfig.tenantField, tenantId, {
          secondaryTenantField: opConfig.secondaryTenantField,
          secondaryTenantId: secondaryId,
          mode: opConfig.mode,
          model: tableName,
          operation: 'scoped.insert',
          onViolation: opConfig.onViolation,
        });
        if (actor) {
          guarded = guardWriteData(guarded, actor.field, actor.id, {
            mode: opConfig.mode,
            model: tableName,
            operation: 'scoped.insert',
            onViolation: opConfig.onViolation,
          });
        }
        return guarded as V;
      },
      assertRows<R>(rows: R): R {
        if (ctx?.bypass) {
          notifyBypassOnce(ctx.bypass);
          return rows;
        }
        return verifyResolvedRows(rows, opConfig, 'scoped.assertRows', false, actor) as R;
      },
      eq(): unknown {
        if (!operators) {
          throw new Error(
            'scopemw: db.scoped(table).eq() requires { drizzleOperators: { eq, and } } in createScopedDrizzle().'
          );
        }
        const cond = buildTableTenantCond(
          table,
          opConfig,
          operators,
          tenantId,
          secondaryId,
          actor?.field,
          actor?.id
        );
        if (cond === undefined) {
          throw new MissingScopeContextError(
            `Drizzle table passed to db.scoped().eq() is missing tenant column "${opConfig.tenantField}".`,
            { model: tableName, operation: 'scoped.eq' }
          );
        }
        return cond;
      },
    };
  };

  return new Proxy(db as ScopedDrizzleDb<T>, {
    get(target, prop, receiver) {
      if (prop === 'scoped') {
        return scopedHelper;
      }

      if (prop === 'query') {
        const rawQuery = Reflect.get(target, prop, receiver);
        if (!rawQuery || typeof rawQuery !== 'object') return rawQuery;
        return new Proxy(rawQuery as Record<string, unknown>, {
          get(qTarget, tableKey, qReceiver) {
            const tableDelegate = Reflect.get(qTarget, tableKey, qReceiver);
            if (!tableDelegate || typeof tableDelegate !== 'object') return tableDelegate;
            const tableName = String(tableKey);
            return new Proxy(tableDelegate as Record<string, unknown>, {
              get(dTarget, methodKey, dReceiver) {
                const fn = Reflect.get(dTarget, methodKey, dReceiver);
                if (
                  typeof fn !== 'function' ||
                  (methodKey !== 'findMany' && methodKey !== 'findFirst')
                ) {
                  return fn;
                }
                const opName = `query.${tableName}.${methodKey}`;
                return (...qArgs: unknown[]) => {
                  const baseOpCfg = resolveOpConfig(tableName, resolved, opName);
                  const opConfig =
                    resolved.enforceOperations?.has(String(methodKey).toLowerCase()) &&
                    baseOpCfg.mode !== 'enforce'
                      ? { ...baseOpCfg, mode: 'enforce' as const }
                      : baseOpCfg;
                  const ctx = getScopeContext();
                  if (ctx?.bypass) {
                    assertBypassAllowed(ctx.bypass, resolved, opName);
                    notifyBypassOnce(ctx.bypass);
                    return fn.apply(dTarget, qArgs);
                  }
                  if (!ctx || ctx.tenantId.length === 0) {
                    const event = emitViolation(opConfig, {
                      code: 'MISSING_CONTEXT',
                      model: tableName,
                      operation: opName,
                      message: `Missing tenant context for Drizzle db.${opName}(). Wrap execution in withTenant().`,
                    });
                    if (opConfig.mode === 'enforce') {
                      throw new MissingScopeContextError(event.message, {
                        model: tableName,
                        operation: opName,
                      });
                    }
                    return fn.apply(dTarget, qArgs);
                  }
                  enforceSecondaryIfRequired(ctx, opConfig, opName);
                  checkPolicySync(opConfig, ctx, tableName, opName, qArgs[0]);
                  const actor = resolveActorScope(tableName, opConfig, ctx, opName);

                  let sqlWhereInjected = false;
                  let callArgs = qArgs;
                  if (opConfig.mode === 'enforce') {
                    const userOpts = isPlainObject(qArgs[0]) ? { ...qArgs[0] } : {};
                    const userWhere = userOpts.where;
                    userOpts.where = (fields: Record<string, unknown>, ops: DrizzleOperators) => {
                      const tenantCol = fields?.[opConfig.tenantField];
                      const secCol =
                        opConfig.secondaryTenantField && ctx.secondaryTenantId
                          ? fields?.[opConfig.secondaryTenantField]
                          : undefined;
                      const actorCol = actor ? fields?.[actor.field] : undefined;

                      const parts: unknown[] = [];
                      if (tenantCol) parts.push(ops.eq(tenantCol, ctx.tenantId));
                      if (secCol && ctx.secondaryTenantId) parts.push(ops.eq(secCol, ctx.secondaryTenantId));
                      if (actorCol && actor) parts.push(ops.eq(actorCol, actor.id));

                      if (parts.length > 0) sqlWhereInjected = true;
                      const tenantCond = parts.length > 1 ? ops.and(...parts) : parts[0];
                      const existing =
                        typeof userWhere === 'function' ? userWhere(fields, ops) : userWhere;
                      if (tenantCond && existing !== undefined) return ops.and(existing, tenantCond);
                      return tenantCond ?? existing;
                    };
                    callArgs = [userOpts, ...qArgs.slice(1)];
                  }

                  const res = fn.apply(dTarget, callArgs);
                  if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
                    return (res as Promise<unknown>).then((rows) =>
                      verifyResolvedRows(rows, opConfig, opName, !sqlWhereInjected, actor)
                    );
                  }
                  return verifyResolvedRows(res, opConfig, opName, !sqlWhereInjected, actor);
                };
              },
            });
          },
        });
      }

      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') {
        return value;
      }

      if (prop === 'transaction') {
        return (txCallback: (tx: DrizzleLikeDb) => unknown, ...rest: unknown[]) => {
          const ctx = getScopeContext();
          if (ctx?.bypass) {
            assertBypassAllowed(ctx.bypass, resolved, 'transaction');
            notifyBypassOnce(ctx.bypass);
            return value.call(target, txCallback, ...rest);
          }
          if (!ctx || ctx.tenantId.length === 0) {
            const event = emitViolation(resolved, {
              code: 'MISSING_CONTEXT',
              operation: 'transaction',
              message:
                'Missing tenant context for Drizzle db.transaction(). Wrap execution in withTenant().',
            });
            if (resolved.mode === 'enforce') {
              throw new MissingScopeContextError(event.message, { operation: 'transaction' });
            }
            return value.call(target, txCallback, ...rest);
          }
          enforceSecondaryIfRequired(ctx, resolved, 'transaction');
          const wrappedCallback = (rawTx: DrizzleLikeDb) => {
            const scopedTx = createScopedDrizzle(rawTx, config);
            return txCallback(scopedTx);
          };
          return value.call(target, wrappedCallback, ...rest);
        };
      }

      if (RAW_DB_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          if (isInternalRlsBypass()) {
            return value.apply(target, args);
          }
          const ctx = getScopeContext();
          if (ctx?.bypass) {
            assertBypassAllowed(ctx.bypass, resolved, prop);
            notifyBypassOnce(ctx.bypass);
            return value.apply(target, args);
          }
          if (resolved.blockRawQueries) {
            const event = emitViolation(resolved, {
              code: 'RAW_QUERY_BLOCKED',
              operation: prop,
              expectedTenantId: ctx?.tenantId,
              message: `Raw db.${prop}() is blocked on a scoped Drizzle client. Use unsafeBypass() or withDrizzleRls().`,
            });
            if (resolved.mode === 'enforce') {
              throw new RawQueryBlockedError(prop, event.message, {
                expectedTenantId: ctx?.tenantId,
              });
            }
          }
          return value.apply(target, args);
        };
      }

      if (GUARDED_DB_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const tableName = READ_BUILDER_METHODS.has(prop) ? undefined : getDrizzleTableName(args[0]);
          const opConfig = resolveOpConfig(tableName, resolved, prop);
          const ctx = getScopeContext();
          if (ctx?.bypass) {
            assertBypassAllowed(ctx.bypass, resolved, prop);
            notifyBypassOnce(ctx.bypass);
            return value.apply(target, args);
          }
          if (!ctx || ctx.tenantId.length === 0) {
            if (
              READ_BUILDER_METHODS.has(prop) &&
              opConfig.mode === 'shadow' &&
              (Object.keys(resolved.modelModes).length > 0 || Boolean(resolved.enforceOperations?.size))
            ) {
              return wrapSelectBuilder(value.apply(target, args), {
                baseResolved: resolved,
                resolved: opConfig,
                ctx: { tenantId: '' },
                operation: prop,
                operators,
                tenantId: '',
                secondaryId: undefined,
                actor: undefined,
                tenantCond: undefined,
                whereApplied: false,
                missingContext: true,
              });
            }
            const event = emitViolation(opConfig, {
              code: 'MISSING_CONTEXT',
              model: tableName,
              operation: prop,
              message: `Missing tenant context for Drizzle db.${prop}(). Wrap execution in withTenant().`,
            });
            if (opConfig.mode === 'enforce') {
              throw new MissingScopeContextError(event.message, { model: tableName, operation: prop });
            }
            return value.apply(target, args);
          }

          enforceSecondaryIfRequired(ctx, opConfig, prop);

          if (prop === 'insert') {
            checkPolicySync(opConfig, ctx, tableName, prop);
            const actor = resolveActorScope(tableName, opConfig, ctx, prop);
            const builder = value.apply(target, args);
            return wrapInsertBuilder(builder, {
              table: args[0],
              tableName,
              baseResolved: resolved,
              resolved: opConfig,
              operators,
              tenantId: ctx.tenantId,
              secondaryId: ctx.secondaryTenantId,
              actor,
            });
          }

          if (prop === 'update' || prop === 'delete') {
            checkPolicySync(opConfig, ctx, tableName, prop);
            const actor = resolveActorScope(tableName, opConfig, ctx, prop);

            if (!operators) {
              const event = emitViolation(opConfig, {
                code: 'RAW_QUERY_BLOCKED',
                model: tableName,
                operation: prop,
                expectedTenantId: ctx.tenantId,
                message: `Drizzle db.${prop}() is blocked without SQL-level tenant filtering. Pass { drizzleOperators: { eq, and } } to createScopedDrizzle() for automatic WHERE injection, or wrap intentional cross-tenant writes in unsafeBypass().`,
              });
              if (opConfig.mode === 'enforce') {
                throw new RawQueryBlockedError(prop, event.message, {
                  expectedTenantId: ctx.tenantId,
                });
              }
              const rawBuilder = value.apply(target, args);
              return prop === 'update'
                ? wrapShadowUpdateBuilder(rawBuilder, opConfig, ctx.tenantId, ctx.secondaryTenantId, actor, tableName)
                : rawBuilder;
            }

            const tenantCond = buildTableTenantCond(
              args[0],
              opConfig,
              operators,
              ctx.tenantId,
              ctx.secondaryTenantId,
              actor?.field,
              actor?.id,
              Boolean(actor)
            );
            if (tenantCond === undefined) {
              const event = emitViolation(opConfig, {
                code: 'MISSING_CONTEXT',
                model: tableName,
                operation: prop,
                expectedTenantId: ctx.tenantId,
                message: `Drizzle table passed to db.${prop}() is missing required scope column.`,
              });
              if (opConfig.mode === 'enforce') {
                throw new MissingScopeContextError(event.message, { model: tableName, operation: prop });
              }
              return value.apply(target, args);
            }

            const builder = value.apply(target, args);
            if (opConfig.mode === 'shadow') {
              return prop === 'update'
                ? wrapShadowUpdateBuilder(builder, opConfig, ctx.tenantId, ctx.secondaryTenantId, actor, tableName)
                : builder;
            }
            return wrapMutationBuilder(builder, {
              op: prop,
              tableName,
              resolved: opConfig,
              tenantId: ctx.tenantId,
              secondaryId: ctx.secondaryTenantId,
              actor,
              and: operators.and,
              tenantCond,
              whereApplied: false,
            });
          }

          const builder = value.apply(target, args);
          if (READ_BUILDER_METHODS.has(prop)) {
            return wrapSelectBuilder(builder, {
              baseResolved: resolved,
              resolved,
              ctx,
              operation: prop,
              operators,
              tenantId: ctx.tenantId,
              secondaryId: ctx.secondaryTenantId,
              actor: undefined,
              tenantCond: undefined,
              whereApplied: false,
            });
          }
          return builder;
        };
      }

      return value.bind(target);
    },
  });
}

export async function createScopedDrizzleAsync<T extends DrizzleLikeDb>(
  db: T,
  config: DrizzleScopeConfig = {}
): Promise<ScopedDrizzleDb<T>> {
  if (config.drizzleOperators === false || config.drizzleOperators !== undefined) {
    return createScopedDrizzle(db, config);
  }
  let resolvedOps = tryAutoResolveDrizzleOperators();
  if (!resolvedOps) {
    try {
      const pkg = 'drizzle-orm';
      const mod = (await import(pkg)) as Partial<DrizzleOperators> | undefined;
      if (typeof mod?.eq === 'function' && typeof mod?.and === 'function') {
        cachedAutoOps = { eq: mod.eq, and: mod.and };
        resolvedOps = cachedAutoOps;
      }
    } catch {
      // Fall back to fail-closed mode when drizzle-orm is not resolvable
    }
  }
  return createScopedDrizzle(db, resolvedOps ? { ...config, drizzleOperators: resolvedOps } : config);
}

export type SqlTagFunction = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;

export interface DrizzleRlsOptions {
  readonly settingName?: string;
  readonly secondarySettingName?: string;
  readonly sqlTag?: SqlTagFunction;
  readonly buildSetConfigQuery?: (settingName: string, tenantId: string) => unknown;
  readonly driver?: 'drizzle' | 'pg';
}

function buildRlsPayload(
  settingName: string,
  value: string,
  options: DrizzleRlsOptions
): unknown {
  if (options.buildSetConfigQuery) {
    return options.buildSetConfigQuery(settingName, value);
  }
  if (options.sqlTag) {
    const template = Object.assign(['SELECT set_config(', ', ', ', true)'], {
      raw: ['SELECT set_config(', ', ', ', true)'],
    }) as TemplateStringsArray;
    return options.sqlTag(template, settingName, value);
  }
  if (options.driver === 'pg') {
    return {
      text: 'SELECT set_config($1, $2, true)',
      values: [settingName, value],
    };
  }
  throw new Error(
    'scopemw: withDrizzleRls() requires `sqlTag: sql` (from drizzle-orm), `buildSetConfigQuery`, or `driver: "pg"` to construct a valid driver SQL object.'
  );
}

export async function withDrizzleRls<T>(
  db: DrizzleLikeDb,
  fn: (tx: DrizzleLikeDb) => Promise<T>,
  options: DrizzleRlsOptions
): Promise<T> {
  const tenantId = requireTenantId();
  const ctx = getScopeContext();

  const settingName = options.settingName ?? 'app.current_tenant_id';
  if (!PG_SETTING_NAME_RE.test(settingName)) {
    throw new Error(`Invalid PostgreSQL RLS setting name: "${settingName}".`);
  }
  if (options.secondarySettingName && !PG_SETTING_NAME_RE.test(options.secondarySettingName)) {
    throw new Error(
      `Invalid PostgreSQL secondary RLS setting name: "${options.secondarySettingName}".`
    );
  }

  if (typeof db.transaction !== 'function') {
    throw new MissingScopeContextError('Drizzle client does not expose a transaction() method.');
  }

  const primaryPayload = buildRlsPayload(settingName, tenantId, options);
  const secondaryPayload =
    options.secondarySettingName && ctx?.secondaryTenantId
      ? buildRlsPayload(options.secondarySettingName, ctx.secondaryTenantId, options)
      : undefined;

  return db.transaction(async (tx) => {
    if (typeof tx.execute !== 'function') {
      throw new MissingScopeContextError(
        'Drizzle transaction does not expose an execute() method.'
      );
    }
    await withInternalRlsBypass(() => tx.execute!(primaryPayload));
    if (secondaryPayload !== undefined) {
      await withInternalRlsBypass(() => tx.execute!(secondaryPayload));
    }
    return fn(tx);
  });
}
