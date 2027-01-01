import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  getScopeContext,
  isInternalRlsBypass,
  requireTenantId,
  unsafeBypass,
  unsafeSwitchTenant,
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
  resolveRlsSettings,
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

export {
  getScopeContext,
  requireTenantId,
  unsafeBypass,
  unsafeSwitchTenant,
  withScope,
  withTenant,
};
export type { DrizzleOperators, DrizzleScopeConfig };

const SELECT_METHODS = new Set(['select', 'selectDistinct', 'selectDistinctOn']);
const WRITE_METHODS = new Set(['insert', 'update', 'delete']);
/** `all`/`get`/`values`/`run` take raw SQL on SQLite; the client and session skip the guard entirely. */
const RAW_DB_METHODS = new Set(['execute', 'run', 'all', 'get', 'values']);
const RAW_DB_HANDLES = new Set(['$client', 'session']);
const TERMINAL_METHODS = new Set(['all', 'get', 'values', 'execute', 'run', 'sync']);
const JOIN_METHOD_RE = /^(inner|left|right|full|cross)Join(Lateral)?$/;
/** Joins whose ON clause does not remove rows of the joined table. */
const WHERE_FILTERED_JOIN_RE = /^(right|full|cross)/;
const RAW_SUBQUERY_RE = /\b(select|table|union|intersect|except)\b|--|\/\*|;/i;
const DRIZZLE_NAME_SYM = Symbol.for('drizzle:Name');
const DRIZZLE_ORIGINAL_NAME_SYM = Symbol.for('drizzle:OriginalName');
const DRIZZLE_VIEW_SYM = Symbol.for('drizzle:ViewBaseConfig');
const DRIZZLE_INLINE_FK_SYMS = ['Pg', 'SQLite', 'MySql', 'SingleStore'].map((d) =>
  Symbol.for(`drizzle:${d}InlineForeignKeys`)
);
const DRIZZLE_KIND_SYM = Symbol.for('drizzle:entityKind');
const DRIZZLE_EXTRA_CONFIG_SYM = Symbol.for('drizzle:ExtraConfigBuilder');
const DRIZZLE_EXTRA_COLUMNS_SYM = Symbol.for('drizzle:ExtraConfigColumns');

type AnyFn = (...args: unknown[]) => unknown;
type Dict = Record<PropertyKey, unknown>;

/** Queries and subqueries built through a scoped client, with the scope they are bound to. */
const guardedQueries = new WeakMap<object, string>();

interface DrizzleModule extends DrizzleOperators {
  readonly sql?: SqlTag;
}

type SqlTag = SqlTagFunction & { readonly param: (value: unknown, encoder: unknown) => unknown };

let cachedAutoOps: DrizzleModule | null | undefined;

function readDrizzleModule(mod: Partial<DrizzleModule> | undefined): DrizzleModule | undefined {
  return typeof mod?.eq === 'function' && typeof mod.and === 'function'
    ? { eq: mod.eq, and: mod.and, sql: mod.sql }
    : undefined;
}

function tryAutoResolveDrizzleOperators(): DrizzleModule | undefined {
  if (cachedAutoOps !== undefined) return cachedAutoOps ?? undefined;
  cachedAutoOps = null;
  if (
    typeof createRequire === 'function' &&
    typeof process !== 'undefined' &&
    typeof process.cwd === 'function'
  ) {
    try {
      cachedAutoOps =
        readDrizzleModule(createRequire(join(process.cwd(), 'package.json'))('drizzle-orm')) ??
        null;
    } catch {
      // Host runtime does not expose CJS require for drizzle-orm (e.g., Edge/bundler)
    }
  }
  return cachedAutoOps ?? undefined;
}

/** Database name of a table or view; aliases resolve to the table they stand for. */
function getDrizzleTableName(table: unknown): string | undefined {
  if (!table || typeof table !== 'object') return undefined;
  const t = table as Dict;
  const view = t[DRIZZLE_VIEW_SYM] as { originalName?: unknown; name?: unknown } | undefined;
  const meta = t._ as { name?: unknown } | undefined;
  const names = [
    t[DRIZZLE_ORIGINAL_NAME_SYM],
    t[DRIZZLE_NAME_SYM],
    view?.originalName,
    view?.name,
    meta?.name,
  ];
  return names.find((n): n is string => typeof n === 'string' && n.length > 0);
}

function isSqlNode(value: unknown): value is { queryChunks: unknown[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { queryChunks?: unknown }).queryChunks)
  );
}

interface DrizzleForeignKey {
  /** Row keys and target columns, pairwise. */
  readonly pairs: ReadonlyArray<{
    readonly key: string;
    readonly column: unknown;
    readonly target: unknown;
  }>;
  readonly table: unknown;
}

/** Foreign keys declared with `.references()`, `foreignKey()` or `relations()`. */
function foreignKeysOf(table: unknown, schema: unknown): DrizzleForeignKey[] {
  const t = table as Dict;
  const extra =
    typeof t[DRIZZLE_EXTRA_CONFIG_SYM] === 'function'
      ? (t[DRIZZLE_EXTRA_CONFIG_SYM] as AnyFn)(t[DRIZZLE_EXTRA_COLUMNS_SYM] ?? t)
      : undefined;
  const declared = [
    ...DRIZZLE_INLINE_FK_SYMS.flatMap((s) => (Array.isArray(t[s]) ? (t[s] as unknown[]) : [])),
    ...(extra && typeof extra === 'object' ? Object.values(extra).flat() : []),
  ] as Array<
    | {
        reference?: () => { columns: unknown[]; foreignColumns: unknown[]; foreignTable?: unknown };
      }
    | undefined
  >;
  const links = declared.flatMap((fk) => {
    if (typeof fk?.reference !== 'function') return [];
    const ref = fk.reference();
    return [{ from: ref.columns, to: ref.foreignColumns }];
  });
  const name = getDrizzleTableName(table);
  for (const entry of Object.values(
    (schema ?? {}) as Record<string, { dbName?: string; relations?: Dict } | undefined>
  )) {
    if (!entry || entry.dbName !== name) continue;
    for (const rel of Object.values(entry.relations ?? {})) {
      const config = (
        rel as { config?: { fields?: unknown[]; references?: unknown[] } } | undefined
      )?.config;
      if (config?.fields && config.references)
        links.push({ from: config.fields, to: config.references });
    }
  }
  const keys = Object.keys(t);
  return links.map(({ from, to }) => ({
    table: (to[0] as Dict).table,
    pairs: from.map((column, i) => ({
      key:
        keys.find(
          (k) => t[k] === column || (t[k] as Dict | undefined)?.name === (column as Dict).name
        ) ?? '',
      column,
      target: to[i],
    })),
  }));
}

/** Parenthesizes user SQL: `a or b` AND-ed with a tenant filter would otherwise escape it. */
function parenthesize(condition: unknown): unknown {
  if (!isSqlNode(condition)) return condition;
  const SqlClass = condition.constructor as new (chunks: unknown[]) => unknown;
  // Drizzle renders an array chunk as a parenthesized list.
  return new SqlClass([[condition]]);
}

function scopeKey(ctx: TenantContext | undefined): string {
  return ctx && !ctx.bypass ? `${ctx.tenantId}\0${ctx.secondaryTenantId ?? ''}` : '';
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
  model?: string,
  /** Columns whose target is verified in SQL. */
  verified: ReadonlySet<string> = new Set()
): void {
  if (opConfig.strictForeignKeys) {
    const undeclared = findUndeclaredScalarFkFields(payload, opConfig, opConfig.maxDepth).filter(
      (u) => !verified.has(u.field)
    );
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
  const refs = collectForeignKeyRefs(payload, opConfig.foreignKeyMap, opConfig.maxDepth).filter(
    (ref) => ref.rule.mode === 'reject' || !verified.has(ref.field)
  );
  if (refs.length === 0) return;
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    const msg =
      ref.rule.mode === 'verify'
        ? `Raw scalar foreign key "${ref.field}" cannot be verified: declare it with .references() or relations() in the Drizzle schema.`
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
  ctx: TenantContext | undefined,
  operation: string,
  requireTenantField: boolean,
  actor?: { field: string; id: string }
): unknown {
  if (ctx?.bypass || !ctx?.tenantId) return rows;
  const options = {
    maxDepth: resolved.maxDepth,
    mode: resolved.mode,
    operation,
    requireTenantField,
    onViolation: resolved.onViolation,
  };
  assertOwnership(rows, resolved.tenantField, ctx.tenantId, {
    ...options,
    secondaryTenantField: resolved.secondaryTenantField,
    secondaryTenantId: ctx.secondaryTenantId,
  });
  if (actor) assertOwnership(rows, actor.field, actor.id, options);
  return rows;
}

interface TableScope {
  readonly config: ResolvedScopeConfig;
  readonly name: string | undefined;
  readonly scoped: boolean;
  /** Tenant predicate to enforce in SQL; undefined in shadow mode or without operators. */
  readonly cond?: unknown;
  readonly actor?: { field: string; id: string };
}

interface BuilderState {
  readonly kind: 'select' | 'insert' | 'update' | 'delete' | 'query';
  readonly operation: string;
  readonly ctx: TenantContext | undefined;
  table?: unknown;
  /** Scope of the main table. */
  scope?: TableScope;
  readonly conds: unknown[];
  userWhere?: unknown;
  insertHasValues?: boolean;
  /** A shared table is part of the result, so its rows may carry any tenant value. */
  hasSharedTable?: boolean;
  /** Rows were not filtered in SQL and must prove their tenant themselves. */
  unfiltered?: boolean;
  /** Relational `where` callbacks Drizzle has not evaluated yet. */
  readonly pendingFilters?: Set<string>;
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
  const foreignKeyCache = new WeakMap<object, DrizzleForeignKey[]>();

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
        throw new MissingScopeContextError(event.message, {
          model: tableName,
          operation: 'scoped',
        });
      }
    } else {
      enforceSecondaryIfRequired(ctx, opConfig, 'scoped');
    }

    const tenantId = ctx?.tenantId ?? '';
    const secondaryId = ctx?.secondaryTenantId;
    const actor =
      ctx && !ctx.bypass ? resolveActorScope(tableName, opConfig, ctx, 'scoped') : undefined;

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
          flat: true,
          secondaryTenantField: opConfig.secondaryTenantField,
          secondaryTenantId: secondaryId,
          mode: opConfig.mode,
          model: tableName,
          operation: 'scoped.insert',
          onViolation: opConfig.onViolation,
        });
        if (actor) {
          guarded = guardWriteData(guarded, actor.field, actor.id, {
            flat: true,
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
        return verifyResolvedRows(rows, opConfig, ctx, 'scoped.assertRows', false, actor) as R;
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

  const violate = (
    config: ResolvedScopeConfig,
    code: 'MISSING_CONTEXT' | 'CROSS_TENANT_SPOOF' | 'RAW_QUERY_BLOCKED',
    operation: string,
    message: string,
    model?: string
  ): void => {
    const expectedTenantId = getScopeContext()?.tenantId;
    emitViolation(config, { code, model, operation, expectedTenantId, message });
    if (config.mode !== 'enforce') return;
    if (code === 'RAW_QUERY_BLOCKED') {
      throw new RawQueryBlockedError(operation, message, { model, expectedTenantId });
    }
    const ErrorClass =
      code === 'MISSING_CONTEXT' ? MissingScopeContextError : CrossTenantSpoofError;
    throw new ErrorClass(message, { model, operation, expectedTenantId });
  };

  const bypassed = (operation: string): boolean => {
    const ctx = getScopeContext();
    if (!ctx?.bypass) return false;
    assertBypassAllowed(ctx.bypass, resolved, operation);
    notifyBypassOnce(ctx.bypass);
    return true;
  };

  /** `excludeModels` shares a table; with `scopedModels`, so does lacking the tenant column. */
  const isTableScoped = (name: string | undefined, hasTenantColumn: boolean): boolean => {
    const key = name?.toLowerCase();
    if (key !== undefined && resolved.excludeModels?.has(key)) return false;
    if (resolved.scopedModels && !(key !== undefined && resolved.scopedModels.has(key))) {
      return hasTenantColumn;
    }
    return true;
  };

  /**
   * Rejects SQL that reads data outside the guard: hand-written subqueries, and query builders that
   * were not created by this scoped client. Returns the rendered text with values elided.
   */
  const inspectSql = (node: unknown, operation: string): string => {
    if (node === null || typeof node !== 'object') return '?';
    const boundTo = guardedQueries.get(node);
    if (boundTo !== undefined) {
      if (boundTo !== scopeKey(getScopeContext())) {
        violate(
          resolved,
          'CROSS_TENANT_SPOOF',
          operation,
          'Subquery was built for a different tenant scope.'
        );
      }
      return '?';
    }
    const n = node as Dict;
    if (isSqlNode(node)) return node.queryChunks.map((c) => inspectSql(c, operation)).join('');
    if (Array.isArray(node)) return `(${node.map((c) => inspectSql(c, operation)).join(',')})`;
    if (
      Array.isArray(n.value) &&
      n.value.every((v) => typeof v === 'string') &&
      !('encoder' in n)
    ) {
      return n.value.join('');
    }
    if ('fieldAlias' in n && 'sql' in n) return inspectSql(n.sql, operation);
    if ('encoder' in n && 'value' in n) return inspectSql(n.value, operation);
    if ((n.constructor as unknown as Dict | undefined)?.[DRIZZLE_KIND_SYM] === 'Placeholder')
      return '?';
    const isColumnOrTable = 'columnType' in n || getDrizzleTableName(n) !== undefined;
    if (!isColumnOrTable && typeof n.getSQL === 'function') {
      violate(
        resolved,
        'RAW_QUERY_BLOCKED',
        operation,
        'Subquery was not built by the scoped Drizzle client, so it is not tenant-filtered.'
      );
    }
    return '?';
  };

  const assertSafeSql = (node: unknown, operation: string): void => {
    if (!resolved.blockRawQueries || node === null || typeof node !== 'object') return;
    if (isPlainObject(node) && !isSqlNode(node)) {
      for (const value of Object.values(node)) assertSafeSql(value, operation);
      return;
    }
    if (Array.isArray(node)) {
      for (const value of node) assertSafeSql(value, operation);
      return;
    }
    const text = inspectSql(node, operation).replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`/g, '');
    let depth = 0;
    let unbalanced = false;
    for (const ch of text) {
      if (ch === '(') depth++;
      else if (ch === ')' && --depth < 0) unbalanced = true;
    }
    if (unbalanced || depth !== 0 || RAW_SUBQUERY_RE.test(text)) {
      violate(
        resolved,
        'RAW_QUERY_BLOCKED',
        operation,
        `Raw SQL in Drizzle ${operation}() contains a subquery, comment or unbalanced parentheses and cannot be tenant-filtered. Build the subquery with the scoped client, or use unsafeBypass().`
      );
    }
  };

  /** Checks an argument, or whatever a callback argument returns when Drizzle evaluates it. */
  const guardArg = (arg: unknown, operation: string): unknown => {
    if (typeof arg !== 'function') {
      assertSafeSql(arg, operation);
      return arg;
    }
    return (...args: unknown[]) => {
      const result = (arg as AnyFn)(...args);
      assertSafeSql(result, operation);
      return result;
    };
  };

  const scopeTable = (
    table: unknown,
    operation: string,
    ctx: TenantContext | undefined
  ): TableScope => {
    if (table !== null && typeof table === 'object' && guardedQueries.has(table)) {
      inspectSql(table, operation);
      return { config: resolved, name: undefined, scoped: false };
    }
    const name = getDrizzleTableName(table);
    const config = resolveOpConfig(name, resolved, operation);
    if (name === undefined && typeof (table as Dict | undefined)?.getSQL === 'function') {
      violate(
        config,
        'RAW_QUERY_BLOCKED',
        operation,
        `Drizzle ${operation}() on raw SQL or an unscoped subquery cannot be tenant-filtered.`
      );
      return { config, name, scoped: false };
    }
    const hasTenantColumn = Boolean((table as Dict | undefined)?.[config.tenantField]);
    if (!isTableScoped(name, hasTenantColumn)) return { config, name, scoped: false };

    if (!ctx?.tenantId) {
      violate(
        config,
        'MISSING_CONTEXT',
        operation,
        `Missing tenant context for Drizzle ${operation}(${name ?? 'table'}). Wrap execution in withTenant().`,
        name
      );
      return { config, name, scoped: true };
    }
    enforceSecondaryIfRequired(ctx, config, operation);
    checkPolicySync(config, ctx, name, operation);
    const actor = resolveActorScope(name, config, ctx, operation);
    if (!operators) return { config, name, scoped: true, actor };

    const cond = buildTableTenantCond(
      table,
      config,
      operators,
      ctx.tenantId,
      ctx.secondaryTenantId,
      actor?.field,
      actor?.id,
      Boolean(actor)
    );
    // Unnamed sources are not Drizzle tables; reads from them must prove every row instead.
    const isWrite = WRITE_METHODS.has(operation);
    if (cond === undefined && (name !== undefined || isWrite)) {
      violate(
        config,
        'MISSING_CONTEXT',
        operation,
        `Drizzle table "${name ?? 'unknown'}" in ${operation}() is missing required scope column "${config.tenantField}". List shared tables in excludeModels.`,
        name
      );
    }
    return {
      config,
      name,
      scoped: true,
      actor,
      ...(config.mode === 'enforce' ? { cond } : {}),
    };
  };

  const both = (user: unknown, cond: unknown): unknown =>
    user === undefined ? cond : operators!.and(parenthesize(user), cond);

  /** AND-s the tenant predicate into a user condition or condition callback. */
  const withCondition = (user: unknown, cond: unknown, operation: string): unknown => {
    const guarded = guardArg(user, operation);
    if (cond === undefined) return guarded;
    return typeof guarded === 'function'
      ? (...args: unknown[]) => both((guarded as AnyFn)(...args), cond)
      : both(guarded, cond);
  };

  /** (Re)writes the builder's WHERE so it holds the tenant predicate from the moment it exists. */
  const applyWhere = (builder: Dict, state: BuilderState): Dict => {
    if (state.conds.length === 0 && state.userWhere === undefined) return builder;
    if (typeof builder.where !== 'function') {
      state.unfiltered = true;
      return builder;
    }
    const cond = state.conds.length > 1 ? operators!.and(...state.conds) : state.conds[0];
    const next = (builder.where as AnyFn).call(
      builder,
      withCondition(state.userWhere, cond, `${state.operation}.where`)
    );
    return (next ?? builder) as Dict;
  };

  const assertBound = (state: BuilderState): void => {
    const current = getScopeContext();
    if (!state.ctx?.tenantId || !state.scope?.scoped || current?.bypass) return;
    if (scopeKey(current) !== scopeKey(state.ctx)) {
      violate(
        state.scope.config,
        'CROSS_TENANT_SPOOF',
        state.operation,
        `Query was built for tenant "${state.ctx.tenantId}" but executed ${current ? `as "${current.tenantId}"` : 'outside its scope'}.`,
        state.scope.name
      );
    }
  };

  const verifyRows = (rows: unknown, state: BuilderState): unknown => {
    if (state.pendingFilters?.size) {
      violate(
        state.scope?.config ?? resolved,
        'RAW_QUERY_BLOCKED',
        state.operation,
        `Drizzle did not apply the tenant filter for ${[...state.pendingFilters].join(', ')}; this relational query API is not supported.`
      );
    }
    const reads = state.kind === 'select' || state.kind === 'query';
    if (!reads || !state.scope?.scoped || (state.hasSharedTable && !state.unfiltered)) return rows;
    return verifyResolvedRows(
      rows,
      state.scope.config,
      state.ctx,
      state.operation,
      Boolean(state.unfiltered),
      state.scope.actor
    );
  };

  const runTerminal = (run: () => unknown, state: BuilderState): unknown => {
    assertBound(state);
    const rows = run();
    return rows !== null && typeof rows === 'object' && typeof (rows as Dict).then === 'function'
      ? Promise.resolve(rows).then((r) => verifyRows(r, state))
      : verifyRows(rows, state);
  };

  const wrapPrepared = (prepared: unknown, state: BuilderState): unknown => {
    if (prepared === null || typeof prepared !== 'object') return prepared;
    return new Proxy(prepared as Dict, {
      get(target, prop) {
        const val = Reflect.get(target, prop, target);
        if (typeof val !== 'function') return val;
        return typeof prop === 'string' && TERMINAL_METHODS.has(prop)
          ? (...args: unknown[]) => runTerminal(() => val.apply(target, args), state)
          : val.bind(target);
      },
    });
  };

  const scopedForeignKeys = (table: unknown): DrizzleForeignKey[] => {
    let keys = foreignKeyCache.get(table as object);
    if (!keys) {
      const schema = ((db as unknown as Dict)._ as Dict | undefined)?.schema;
      keys = foreignKeysOf(table, schema).filter((fk) => {
        const hasTenantColumn = Boolean((fk.table as Dict | undefined)?.[resolved.tenantField]);
        // A key that includes the tenant column is already enforced by the database.
        return (
          hasTenantColumn &&
          isTableScoped(getDrizzleTableName(fk.table), true) &&
          !fk.pairs.some((p) => p.key === resolved.tenantField)
        );
      });
      foreignKeyCache.set(table as object, keys);
    }
    return keys;
  };

  /**
   * Replaces raw foreign keys with `nullif(value, <the same value if it belongs to someone else>)`, so the
   * check runs inside the write itself: no extra query, and it works in batches and prepared statements.
   */
  const verifyForeignKeys = (
    row: Record<string, unknown>,
    state: BuilderState,
    operation: string
  ): Record<string, unknown> => {
    const { config, name } = state.scope!;
    const ctx = state.ctx!;
    const out = { ...row };
    for (const fk of scopedForeignKeys(state.table)) {
      const values = fk.pairs.map((p) => row[p.key]);
      if (values.every((v) => v === undefined) || values.includes(null)) continue;
      const sql =
        (operators as DrizzleModule | undefined)?.sql ?? tryAutoResolveDrizzleOperators()?.sql;
      if (!operators || !sql || values.includes(undefined)) {
        violate(
          config,
          'CROSS_TENANT_SPOOF',
          operation,
          `Foreign key "${fk.pairs.map((p) => p.key).join(', ')}" cannot be verified: ${values.includes(undefined) ? 'set all its columns' : 'pass { eq, and, sql } as drizzleOperators'}.`,
          name
        );
        continue;
      }
      const target = getDrizzleTableName(fk.table);
      const actor = resolveActorScope(target, config, ctx, operation);
      const own = buildTableTenantCond(
        fk.table,
        config,
        operators,
        ctx.tenantId,
        ctx.secondaryTenantId,
        actor?.field,
        actor?.id
      );
      const match = operators.and(...fk.pairs.map((p, i) => operators.eq(p.target, values[i])));
      const first = fk.pairs[0]!;
      // The derived table lets MySQL read the table it is writing to (self-references).
      const value = isSqlNode(values[0]) ? values[0] : sql.param(values[0], first.column);
      out[first.key] =
        sql`nullif(${value}, (select k from (select ${first.target} as k from ${fk.table} where ${match} and (${own}) is not true limit 1) as scopemw_fk))`;
    }
    return out;
  };

  const guardedRows = (
    payload: unknown,
    state: BuilderState,
    operation: string,
    creates: boolean
  ): unknown => {
    const scope = state.scope!;
    const config = resolveOpConfig(scope.name, resolved, operation);
    let rows = payload;
    if (scope.scoped && state.ctx?.tenantId) {
      const options = {
        mode: config.mode,
        model: scope.name,
        operation,
        flat: true,
        onViolation: config.onViolation,
      };
      const guard = creates ? guardWriteData : guardMutationData;
      rows = guard(payload, config.tenantField, state.ctx.tenantId, {
        ...options,
        secondaryTenantField: config.secondaryTenantField,
        secondaryTenantId: state.ctx.secondaryTenantId,
      });
      if (scope.actor) rows = guard(rows, scope.actor.field, scope.actor.id, options);
      const verified = operators && config.mode === 'enforce' ? scopedForeignKeys(state.table) : [];
      guardDrizzleForeignKeys(
        rows,
        config,
        state.ctx.tenantId,
        operation,
        scope.name,
        new Set(verified.flatMap((fk) => fk.pairs.map((p) => p.key)))
      );
    }
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      if (isPlainObject(row))
        for (const value of Object.values(row)) assertSafeSql(value, operation);
    }
    if (scope.scoped && state.ctx?.tenantId && config.mode === 'enforce') {
      const verify = (row: unknown): unknown =>
        isPlainObject(row) ? verifyForeignKeys(row, state, operation) : row;
      return Array.isArray(rows) ? rows.map(verify) : verify(rows);
    }
    return rows;
  };

  const guardedConflict = (input: unknown, state: BuilderState): unknown => {
    const operation = 'insert.onConflictDoUpdate';
    const scope = state.scope!;
    const conflict = { ...(input as Record<string, unknown>) };
    conflict.set = guardedRows(conflict.set, state, operation, false);
    assertSafeSql([conflict.where, conflict.targetWhere, conflict.setWhere], operation);
    if (!scope.scoped || !state.ctx?.tenantId) return conflict;

    const config = resolveOpConfig(scope.name, resolved, operation);
    if (!operators) {
      violate(
        config,
        'RAW_QUERY_BLOCKED',
        operation,
        'Drizzle insert().onConflictDoUpdate() is blocked without SQL-level tenant filtering. Pass { drizzleOperators: { eq, and } } to createScopedDrizzle(), or wrap intentional cross-tenant upserts in unsafeBypass().',
        scope.name
      );
      return conflict;
    }
    if (config.mode !== 'enforce') return conflict;
    const cond = buildTableTenantCond(
      state.table,
      config,
      operators,
      state.ctx.tenantId,
      state.ctx.secondaryTenantId,
      scope.actor?.field,
      scope.actor?.id,
      Boolean(scope.actor)
    );
    if (cond === undefined) {
      violate(
        config,
        'MISSING_CONTEXT',
        operation,
        'Drizzle table passed to db.insert().onConflictDoUpdate() is missing required scope column.',
        scope.name
      );
    }
    // `where` is Drizzle's deprecated spelling of `setWhere`; it rejects configs that use both.
    const { where, setWhere, ...rest } = conflict;
    return { ...rest, setWhere: both(setWhere ?? where, cond) };
  };

  const wrapBuilder = (builder: unknown, state: BuilderState): unknown => {
    if (builder === null || typeof builder !== 'object') return builder;

    const wrapResult = (target: Dict, proxy: unknown, next: unknown): unknown => {
      if (next === target) return proxy;
      if (next === null || typeof next !== 'object' || next instanceof Promise) return next;
      const n = next as Dict;
      if (isSqlNode(next) || (n._ as Dict | undefined)?.sql !== undefined) {
        guardedQueries.set(next, scopeKey(state.ctx));
        return next;
      }
      const isBuilder = ['then', 'from', 'where', 'set', 'values'].some(
        (k) => typeof n[k] === 'function'
      );
      return isBuilder ? wrapBuilder(next, state) : next;
    };

    const proxy: unknown = new Proxy(builder as Dict, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, target);
        if (typeof val !== 'function' || typeof prop !== 'string' || prop === 'constructor')
          return val;
        const call = (...args: unknown[]): unknown =>
          wrapResult(target, receiver, val.apply(target, args));

        if (prop === 'then') {
          return (onFulfilled?: AnyFn, onRejected?: AnyFn) =>
            new Promise((resolve, reject) => {
              assertBound(state);
              val.call(target, resolve, reject);
            })
              .then((rows) => verifyRows(rows, state))
              .then(onFulfilled, onRejected);
        }
        if (prop === 'catch' || prop === 'finally') {
          return (handler?: AnyFn) =>
            new Promise((resolve, reject) => {
              (receiver as PromiseLike<unknown>).then(resolve, reject);
            })[prop](handler as never);
        }
        if (prop === 'getSelectedFields') return val.bind(target);
        if (prop === 'prepare' || prop === '_prepare') {
          return (...args: unknown[]) => wrapPrepared(val.apply(target, args), state);
        }

        if (state.kind === 'insert' && !state.insertHasValues) {
          if (prop === 'values') {
            return (payload: unknown, ...rest: unknown[]) => {
              const rows = guardedRows(payload, state, 'insert.values', true);
              state.insertHasValues = true;
              return call(rows, ...rest);
            };
          }
          if (prop === 'select') {
            return (...args: unknown[]) => {
              if (state.scope!.scoped) {
                violate(
                  state.scope!.config,
                  'RAW_QUERY_BLOCKED',
                  'insert.select',
                  'Drizzle insert().select() cannot prove the tenant of the rows it copies. Select them and pass them to values().',
                  state.scope!.name
                );
              }
              return call(...args.map((a) => guardArg(a, 'insert.select')));
            };
          }
        }
        if (prop === 'onConflictDoUpdate') {
          return (conflict: unknown, ...rest: unknown[]) =>
            call(guardedConflict(conflict, state), ...rest);
        }
        if (prop === 'onDuplicateKeyUpdate') {
          return (...args: unknown[]) => {
            if (state.scope!.scoped) {
              violate(
                state.scope!.config,
                'RAW_QUERY_BLOCKED',
                'insert.onDuplicateKeyUpdate',
                "MySQL cannot restrict ON DUPLICATE KEY UPDATE to the active tenant's rows.",
                state.scope!.name
              );
            }
            return call(...args);
          };
        }
        if (TERMINAL_METHODS.has(prop)) {
          return (...args: unknown[]) => runTerminal(() => val.apply(target, args), state);
        }

        if (prop === 'set' && state.kind === 'update') {
          return (values: unknown, ...rest: unknown[]) => {
            const next = val.call(target, guardedRows(values, state, 'update.set', false), ...rest);
            return wrapResult(target, receiver, applyWhere(next as Dict, state));
          };
        }
        const joins = JOIN_METHOD_RE.test(prop);
        if (prop === 'from' || joins) {
          return (source: unknown, ...rest: unknown[]) => {
            const operation = joins ? prop : state.operation;
            const scope = scopeTable(source, operation, state.ctx);
            if (!scope.scoped) state.hasSharedTable = true;
            if (!state.scope?.scoped) state.scope = scope;
            if (scope.scoped && scope.config.mode === 'enforce' && scope.cond === undefined) {
              state.unfiltered = true;
            }

            const inWhere = !joins || prop.startsWith('cross') || WHERE_FILTERED_JOIN_RE.test(prop);
            if (scope.cond !== undefined && inWhere) state.conds.push(scope.cond);
            const args =
              joins && !prop.startsWith('cross')
                ? [withCondition(rest[0], scope.cond, operation), ...rest.slice(1)]
                : rest;
            const next = val.call(target, source, ...args) as Dict;
            return wrapResult(target, receiver, applyWhere(next, state));
          };
        }
        if (prop === 'where') {
          return (condition: unknown) => {
            state.userWhere = condition;
            return wrapResult(target, receiver, applyWhere(target, state));
          };
        }
        return (...args: unknown[]) =>
          call(...args.map((a) => guardArg(a, `${state.operation}.${prop}`)));
      },
    });
    guardedQueries.set(builder, scopeKey(state.ctx));
    guardedQueries.set(proxy as object, scopeKey(state.ctx));
    return proxy;
  };

  const guardRelationalArgs = (
    input: unknown,
    path: string,
    rootName: string | undefined,
    state: BuilderState
  ): Record<string, unknown> => {
    const args: Record<string, unknown> = isPlainObject(input) ? { ...input } : {};
    const isRoot = rootName !== undefined;
    const userWhere = args.where;
    state.pendingFilters!.add(path);
    args.where = (fields: Dict, ops: DrizzleOperators) => {
      state.pendingFilters!.delete(path);
      const user = typeof userWhere === 'function' ? userWhere(fields, ops) : userWhere;
      assertSafeSql(user, state.operation);
      const firstColumn = Object.values(fields ?? {})[0] as { table?: unknown } | undefined;
      const scope = isRoot
        ? state.scope!
        : scopeTable(columnsTable(fields, firstColumn?.table), path, state.ctx);
      if (!scope.scoped || scope.config.mode !== 'enforce') return user;
      const cond = buildTableTenantCond(
        fields,
        scope.config,
        ops,
        state.ctx!.tenantId,
        state.ctx!.secondaryTenantId,
        scope.actor?.field,
        scope.actor?.id
      );
      if (cond === undefined) state.unfiltered = true;
      else return user === undefined ? cond : ops.and(parenthesize(user), cond);
      return user;
    };
    for (const key of ['orderBy', 'extras'] as const) {
      if (args[key] !== undefined) args[key] = guardArg(args[key], `${path}.${key}`);
    }
    if (isPlainObject(args.with)) {
      const nested: Record<string, unknown> = {};
      for (const [rel, value] of Object.entries(args.with)) {
        nested[rel] = value
          ? guardRelationalArgs(value, `${path}.${rel}`, undefined, state)
          : value;
      }
      args.with = nested;
    }
    return args;
  };

  const wrapRelational = (relational: Dict): unknown =>
    new Proxy(relational, {
      get(tables, tableKey) {
        const delegate = Reflect.get(tables, tableKey, tables) as Dict | undefined;
        if (!delegate || typeof delegate !== 'object') return delegate;
        const name = String(tableKey);
        return new Proxy(delegate, {
          get(target, method) {
            const fn = Reflect.get(target, method, target);
            if (typeof fn !== 'function' || (method !== 'findMany' && method !== 'findFirst'))
              return fn;
            return (...args: unknown[]) => {
              const operation = `query.${name}.${method}`;
              if (bypassed(operation)) return fn.apply(target, args);
              const ctx = getScopeContext();
              const scope = scopeRelationalRoot(
                target.table,
                name,
                operation,
                method,
                ctx,
                args[0]
              );
              const state: BuilderState = {
                kind: 'query',
                operation,
                ctx,
                scope,
                conds: [],
                pendingFilters: new Set(),
              };
              const guarded = guardRelationalArgs(args[0], operation, name, state);
              // Callers that never evaluate the filter (test doubles) must prove the rows instead.
              const root = fn.call(target, guarded, ...args.slice(1));
              return wrapRelationalResult(root, state);
            };
          },
        });
      },
    });

  const scopeRelationalRoot = (
    table: unknown,
    key: string,
    operation: string,
    method: string,
    ctx: TenantContext | undefined,
    args: unknown
  ): TableScope => {
    const name = getDrizzleTableName(table) ?? key;
    const base = resolveOpConfig(key, resolveOpConfig(name, resolved, operation), method);
    const hasTenantColumn = table === undefined || Boolean((table as Dict)[base.tenantField]);
    const excludedByKey = resolved.excludeModels?.has(key.toLowerCase()) ?? false;
    if (excludedByKey || !isTableScoped(name, hasTenantColumn)) {
      return { config: base, name, scoped: false };
    }
    if (!ctx?.tenantId) {
      violate(
        base,
        'MISSING_CONTEXT',
        operation,
        `Missing tenant context for Drizzle db.${operation}(). Wrap execution in withTenant().`,
        name
      );
      return { config: base, name, scoped: false };
    }
    enforceSecondaryIfRequired(ctx, base, operation);
    checkPolicySync(base, ctx, key, operation, args);
    return {
      config: base,
      name,
      scoped: true,
      actor: resolveActorScope(key, base, ctx, operation),
    };
  };

  const wrapRelationalResult = (result: unknown, state: BuilderState): unknown => {
    const settle = (rows: unknown): unknown => {
      if (state.pendingFilters!.delete(state.operation)) state.unfiltered = true;
      return verifyRows(rows, state);
    };
    if (result instanceof Promise) return result.then(settle);
    if (
      result === null ||
      typeof result !== 'object' ||
      typeof (result as Dict).then !== 'function'
    ) {
      return settle(result);
    }
    return wrapBuilder(result, state);
  };

  const wrapDb = (source: Dict): unknown =>
    new Proxy(source, {
      get(target, prop) {
        if (prop === 'scoped') return scopedHelper;
        const value = Reflect.get(target, prop, target);
        if (typeof prop !== 'string' || prop in Object.prototype) return value;

        const blockRaw = (): void => {
          if (isInternalRlsBypass() || bypassed(prop) || !resolved.blockRawQueries) return;
          violate(
            resolved,
            'RAW_QUERY_BLOCKED',
            prop,
            `Raw db.${prop} is blocked on a scoped Drizzle client. Use unsafeBypass() or withDrizzleRls().`
          );
        };
        if (RAW_DB_HANDLES.has(prop) && value !== undefined) {
          blockRaw();
          return value;
        }
        if (prop === '_' && isPlainObject(value)) return { ...value, session: undefined };
        if ((prop === 'query' || prop === '_query') && value && typeof value === 'object') {
          return wrapRelational(value as Dict);
        }
        if (typeof value !== 'function') return value;

        return (...args: unknown[]) => {
          const call = (...callArgs: unknown[]): unknown => value.apply(target, callArgs);
          if (RAW_DB_METHODS.has(prop)) {
            blockRaw();
            return call(...args);
          }
          if (bypassed(prop)) return call(...args);
          const ctx = getScopeContext();

          if (prop === 'transaction') {
            if (!ctx?.tenantId) {
              violate(
                resolved,
                'MISSING_CONTEXT',
                prop,
                'Missing tenant context for Drizzle db.transaction(). Wrap execution in withTenant().'
              );
            } else {
              enforceSecondaryIfRequired(ctx, resolved, prop);
            }
            const [callback, ...rest] = args;
            return call((tx: Dict) => (callback as AnyFn)(wrapDb(tx)), ...rest);
          }

          const state: BuilderState = {
            kind: SELECT_METHODS.has(prop) ? 'select' : (prop as BuilderState['kind']),
            operation: prop,
            ctx,
            conds: [],
          };
          if (SELECT_METHODS.has(prop)) {
            if (!ctx?.tenantId && !resolved.scopedModels && !resolved.excludeModels) {
              const config = resolveOpConfig(undefined, resolved, prop);
              if (config.mode === 'enforce') {
                violate(
                  config,
                  'MISSING_CONTEXT',
                  prop,
                  `Missing tenant context for Drizzle db.${prop}(). Wrap execution in withTenant().`
                );
              }
            }
            return wrapBuilder(call(...args.map((a) => guardArg(a, prop))), state);
          }
          if (WRITE_METHODS.has(prop)) {
            const scope = scopeTable(args[0], prop, ctx);
            state.table = args[0];
            state.scope = scope;
            if (scope.cond !== undefined && prop !== 'insert') state.conds.push(scope.cond);
            if (!operators && scope.scoped && prop !== 'insert') {
              violate(
                scope.config,
                'RAW_QUERY_BLOCKED',
                prop,
                `Drizzle db.${prop}() is blocked without SQL-level tenant filtering. Pass { drizzleOperators: { eq, and } } to createScopedDrizzle() for automatic WHERE injection, or wrap intentional cross-tenant writes in unsafeBypass().`,
                scope.name
              );
            }
            const builder = call(...args) as Dict;
            return wrapBuilder(prop === 'delete' ? applyWhere(builder, state) : builder, state);
          }
          if (prop === '$count') {
            const scope = scopeTable(args[0], prop, ctx);
            const counted = call(
              args[0],
              withCondition(args[1], scope.cond, prop),
              ...args.slice(2)
            );
            guardedQueries.set(counted as object, scopeKey(ctx));
            return counted;
          }
          if (prop === 'with') {
            for (const cte of args) assertSafeSql(cte, prop);
            return wrapDb(call(...args) as Dict);
          }
          if (prop === '$with') {
            const cte = call(...args) as { as: AnyFn };
            return {
              as: (query: unknown) => {
                const subquery = cte.as(
                  typeof query === 'function'
                    ? guardArg((qb: Dict) => (query as AnyFn)(wrapDb(qb)), prop)
                    : guardArg(query, prop)
                );
                guardedQueries.set(subquery as object, scopeKey(ctx));
                return subquery;
              },
            };
          }
          if (prop === 'batch') {
            assertSafeSql(args[0], prop);
            return call(...args);
          }
          if (prop !== 'rollback') blockRaw();
          return call(...args);
        };
      },
    });

  return wrapDb(db as unknown as Dict) as ScopedDrizzleDb<T>;
}

/** Relational callbacks receive columns only; recover the table they belong to. */
function columnsTable(fields: Dict, table: unknown): unknown {
  const name = getDrizzleTableName(table);
  return name === undefined ? fields : { ...fields, _: { name } };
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
      resolvedOps = readDrizzleModule((await import(pkg)) as Partial<DrizzleModule>);
      cachedAutoOps = resolvedOps ?? null;
    } catch {
      // Fall back to fail-closed mode when drizzle-orm is not resolvable
    }
  }
  return createScopedDrizzle(
    db,
    resolvedOps ? { ...config, drizzleOperators: resolvedOps } : config
  );
}

export type SqlTagFunction = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;

export interface DrizzleRlsOptions {
  readonly settingName?: string;
  readonly secondarySettingName?: string;
  readonly sqlTag?: SqlTagFunction;
  readonly buildSetConfigQuery?: (settingName: string, tenantId: string) => unknown;
  readonly driver?: 'drizzle' | 'pg';
}

function buildRlsPayload(settingName: string, value: string, options: DrizzleRlsOptions): unknown {
  if (options.buildSetConfigQuery) {
    return options.buildSetConfigQuery(settingName, value);
  }
  const sqlTag =
    options.sqlTag ?? (options.driver === 'pg' ? undefined : tryAutoResolveDrizzleOperators()?.sql);
  if (sqlTag) {
    const template = Object.assign(['SELECT set_config(', ', ', ', true)'], {
      raw: ['SELECT set_config(', ', ', ', true)'],
    }) as TemplateStringsArray;
    return sqlTag(template, settingName, value);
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
  options: DrizzleRlsOptions = {}
): Promise<T> {
  const tenantId = requireTenantId();
  const ctx = getScopeContext();

  const settings = resolveRlsSettings(options, tenantId, ctx?.secondaryTenantId);

  if (typeof db.transaction !== 'function') {
    throw new MissingScopeContextError('Drizzle client does not expose a transaction() method.');
  }

  const payloads = settings.map(([name, value]) => buildRlsPayload(name, value, options));

  return db.transaction(async (tx) => {
    if (typeof tx.execute !== 'function') {
      throw new MissingScopeContextError(
        'Drizzle transaction does not expose an execute() method.'
      );
    }
    for (const payload of payloads) await withInternalRlsBypass(() => tx.execute!(payload));
    return fn(tx);
  });
}
