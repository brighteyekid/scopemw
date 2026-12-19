import { BypassAuditError, CrossTenantSpoofError, OwnershipMismatchError } from './errors.js';
import type {
  BypassMeta,
  PolicyCheckContext,
  PolicyEvaluatorConfig,
  ResolvedForeignKeyRule,
  ResolvedRelationTarget,
  ResolvedScopeConfig,
  ScopeConfig,
  ScopeMode,
  TenantContext,
  ViolationEvent,
} from './types.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const FORBIDDEN_TENANT_OPERATORS = new Set([
  'not',
  'notIn',
  'gt',
  'gte',
  'lt',
  'lte',
  'startsWith',
  'endsWith',
  'contains',
  'search',
]);

const NESTED_WRITE_VERBS = new Set([
  'create',
  'createMany',
  'connect',
  'connectOrCreate',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'set',
  'disconnect',
]);

const RELATION_FILTER_VERBS = new Set(['is', 'isNot', 'some', 'every', 'none']);

export const PG_SETTING_NAME_RE = /^[a-z_][a-z0-9_.]*$/i;

export interface SpoofCheckResult {
  readonly spoofed: boolean;
  readonly attemptedTenantId?: unknown;
  readonly reason?: string;
}

export interface NestedToOneTracker {
  /** Relation key paths of scoped `kind: 'one'` relations requiring post-query tenant verification. */
  readonly requiredPaths: string[][];
  /** Nested field paths (e.g. `['customer', 'tenantId']`) injected into explicit `select` objects. */
  readonly injectedFieldPaths: string[][];
}

export interface AssertOwnershipOptions {
  readonly maxDepth?: number;
  readonly mode?: ScopeMode;
  readonly model?: string;
  readonly operation?: string;
  readonly secondaryTenantField?: string;
  readonly secondaryTenantId?: string;
  /** When true, top-level non-null records missing tenantField fail closed. */
  readonly requireTenantField?: boolean;
  /** Relation paths (e.g. `[['customer']]`) where non-null objects must carry tenantField. */
  readonly requiredTenantPaths?: readonly (readonly string[])[];
  readonly onViolation?: (event: ViolationEvent) => void;
}

export interface GuardWriteOptions {
  readonly secondaryTenantField?: string;
  readonly secondaryTenantId?: string;
  readonly mode?: ScopeMode;
  readonly model?: string;
  readonly operation?: string;
  readonly relationMap?: Readonly<Record<string, ResolvedRelationTarget>>;
  readonly config?: ResolvedScopeConfig;
  readonly maxDepth?: number;
  readonly onViolation?: (event: ViolationEvent) => void;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shallowCloneSafe(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!DANGEROUS_KEYS.has(k)) {
      out[k] = obj[k];
    }
  }
  return out;
}

function toNormalizedSet(
  input?: ReadonlySet<string> | readonly string[]
): ReadonlySet<string> | undefined {
  if (!input) return undefined;
  const set = new Set<string>();
  for (const item of input) {
    set.add(item.toLowerCase());
  }
  return set;
}

export function resolveScopeConfig(config: ScopeConfig = {}): ResolvedScopeConfig {
  const scopedModels = toNormalizedSet(config.scopedModels);
  const excludeModels = toNormalizedSet(config.excludeModels);

  if (scopedModels && excludeModels) {
    for (const m of scopedModels) {
      if (excludeModels.has(m)) {
        throw new Error(
          `scopemw config conflict: model "${m}" appears in both scopedModels and excludeModels.`
        );
      }
    }
  }

  const normalizedRelations: Record<string, ResolvedRelationTarget> = {};
  if (config.relationMap) {
    for (const [relKey, target] of Object.entries(config.relationMap)) {
      if (typeof target === 'string') {
        normalizedRelations[relKey] = { model: target.toLowerCase(), kind: 'many' };
      } else if (target && typeof target === 'object' && typeof target.model === 'string') {
        normalizedRelations[relKey] = {
          model: target.model.toLowerCase(),
          kind: target.kind ?? 'many',
        };
      }
    }
  }

  let postgresRls: ResolvedScopeConfig['postgresRls'];
  if (config.postgresRls === true) {
    postgresRls = { settingName: 'app.current_tenant_id' };
  } else if (config.postgresRls && typeof config.postgresRls === 'object') {
    postgresRls = {
      settingName: config.postgresRls.settingName ?? 'app.current_tenant_id',
      ...(config.postgresRls.secondarySettingName
        ? { secondarySettingName: config.postgresRls.secondarySettingName }
        : {}),
    };
  }

  const normalizedFks: Record<string, ResolvedForeignKeyRule> = {};
  if (config.foreignKeyMap) {
    for (const [fkField, rule] of Object.entries(config.foreignKeyMap)) {
      if (typeof rule === 'string') {
        normalizedFks[fkField] = { model: rule, targetField: 'id' };
      } else if (rule && typeof rule === 'object' && typeof rule.model === 'string') {
        normalizedFks[fkField] = {
          model: rule.model,
          targetField: rule.targetField ?? 'id',
          ...(rule.mode ? { mode: rule.mode } : {}),
        };
      }
    }
  }

  const normalizedModelModes: Record<string, ScopeMode> = {};
  if (config.modelModes) {
    for (const [m, mode] of Object.entries(config.modelModes)) {
      normalizedModelModes[m.toLowerCase()] = mode;
    }
  }

  return {
    tenantField: config.tenantField ?? 'tenantId',
    ...(config.secondaryTenantField ? { secondaryTenantField: config.secondaryTenantField } : {}),
    ...(config.actorField ? { actorField: config.actorField } : {}),
    actorScopedModels: toNormalizedSet(config.actorScopedModels),
    actorBypassRoles: toNormalizedSet(config.actorBypassRoles),
    ...(config.authorize ? { authorize: config.authorize } : {}),
    scopedModels,
    excludeModels,
    relationMap: normalizedRelations,
    foreignKeyMap: normalizedFks,
    strictForeignKeys: config.strictForeignKeys ?? false,
    ...(config.allowedScalarIdFields ? { allowedScalarIdFields: new Set(config.allowedScalarIdFields) } : {}),
    mode: config.mode ?? 'enforce',
    modelModes: normalizedModelModes,
    enforceOperations: toNormalizedSet(config.enforceOperations),
    allowBypass: config.allowBypass ?? true,
    allowedBypassActors: toNormalizedSet(config.allowedBypassActors),
    uniqueStrategy: config.uniqueStrategy ?? 'downgrade',
    blockRawQueries: config.blockRawQueries ?? true,
    maxDepth: config.maxDepth ?? 12,
    ...(postgresRls ? { postgresRls } : {}),
    ...(config.onViolation ? { onViolation: config.onViolation } : {}),
    ...(config.onBypass ? { onBypass: config.onBypass } : {}),
  };
}

export function isModelScoped(model: string | undefined, config: ResolvedScopeConfig): boolean {
  if (!model) return false;
  const normalized = model.toLowerCase();
  if (config.excludeModels?.has(normalized)) return false;
  if (config.scopedModels) return config.scopedModels.has(normalized);
  return true;
}

export function resolveEffectiveMode(
  model: string | undefined,
  config: ResolvedScopeConfig,
  operation?: string
): ScopeMode {
  if (operation && config.enforceOperations?.has(operation.toLowerCase())) {
    return 'enforce';
  }
  if (model) {
    const m = config.modelModes[model.toLowerCase()];
    if (m) return m;
  }
  return config.mode;
}

export function assertBypassAllowed(
  meta: BypassMeta,
  config: ResolvedScopeConfig,
  operation?: string
): void {
  if (!config.allowBypass) {
    throw new BypassAuditError(
      'unsafeBypass() is disabled on this client (allowBypass: false).',
      { operation }
    );
  }
  if (config.allowedBypassActors && !config.allowedBypassActors.has(meta.actor.toLowerCase())) {
    throw new BypassAuditError(
      `unsafeBypass() actor "${meta.actor}" is not in allowedBypassActors.`,
      { operation }
    );
  }
}

export function createPolicyEvaluator(
  config: PolicyEvaluatorConfig
): (req: PolicyCheckContext) => boolean {
  const perms = config.rolePermissions
    ? new Map<string, Set<string>>(
        Object.entries(config.rolePermissions).map(([r, ops]) => [
          r.toLowerCase(),
          new Set(ops.map((o) => o.toLowerCase())),
        ])
      )
    : undefined;

  const modelRoles = config.modelRoles
    ? new Map<string, Set<string>>(
        Object.entries(config.modelRoles).map(([m, roles]) => [
          m.toLowerCase(),
          new Set(roles.map((r) => r.toLowerCase())),
        ])
      )
    : undefined;

  const inheritsRaw = new Map<string, string[]>();
  if (config.roleInherits) {
    for (const [r, parents] of Object.entries(config.roleInherits)) {
      inheritsRaw.set(
        r.toLowerCase(),
        parents.map((p) => p.toLowerCase())
      );
    }
  }

  const expandedRoles = new Map<string, Set<string>>();
  const expandRole = (role: string): Set<string> => {
    const cached = expandedRoles.get(role);
    if (cached) return cached;
    const visited = new Set<string>();
    const stack = [role];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const next = inheritsRaw.get(cur);
      if (next) {
        for (let i = 0; i < next.length; i++) {
          if (!visited.has(next[i]!)) stack.push(next[i]!);
        }
      }
    }
    expandedRoles.set(role, visited);
    return visited;
  };
  for (const r of inheritsRaw.keys()) expandRole(r);

  return (req: PolicyCheckContext): boolean => {
    const roles = req.ctx.roles;
    if (!roles || roles.length === 0) return false;

    const effective = new Set<string>();
    for (let i = 0; i < roles.length; i++) {
      const r = roles[i]!.toLowerCase();
      const exp = expandedRoles.get(r);
      if (exp) {
        for (const er of exp) effective.add(er);
      } else {
        effective.add(r);
      }
    }

    if (modelRoles && req.model) {
      const allowed = modelRoles.get(req.model.toLowerCase());
      if (allowed) {
        let ok = false;
        for (const r of effective) {
          if (allowed.has(r)) {
            ok = true;
            break;
          }
        }
        if (!ok) return false;
      }
    }

    if (perms) {
      const op = req.operation.toLowerCase();
      let ok = false;
      for (const r of effective) {
        const ops = perms.get(r);
        if (ops && (ops.has('*') || ops.has(op))) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }

    return true;
  };
}

export function isActorScoped(
  model: string | undefined,
  config: ResolvedScopeConfig,
  ctx: TenantContext | undefined
): boolean {
  if (!config.actorField) return false;
  if (
    config.actorBypassRoles &&
    ctx?.roles?.some((r) => config.actorBypassRoles!.has(r.toLowerCase()))
  ) {
    return false;
  }
  if (config.actorScopedModels) {
    return Boolean(model && config.actorScopedModels.has(model.toLowerCase()));
  }
  return isModelScoped(model, config);
}

export interface CollectedForeignKeyRef {
  readonly field: string;
  readonly value: unknown;
  readonly rule: ResolvedForeignKeyRule;
}

export function collectForeignKeyRefs(
  data: unknown,
  foreignKeyMap: Readonly<Record<string, ResolvedForeignKeyRule>>,
  maxDepth = 12
): CollectedForeignKeyRef[] {
  const fkKeys = Object.keys(foreignKeyMap);
  if (fkKeys.length === 0 || data === null || data === undefined) return [];
  const results: CollectedForeignKeyRef[] = [];
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth || node === null || node === undefined || typeof node !== 'object') return;
    if (seen.has(node as object)) return;
    seen.add(node as object);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
      return;
    }
    if (!isPlainObject(node)) return;

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (DANGEROUS_KEYS.has(k)) continue;
      const val = node[k];
      if (val === null || val === undefined) continue;

      const rule = foreignKeyMap[k];
      if (rule) {
        let scalar: unknown = val;
        if (isPlainObject(val) && 'set' in val) {
          scalar = val.set;
        }
        if (
          scalar !== null &&
          scalar !== undefined &&
          (typeof scalar === 'string' || typeof scalar === 'number' || typeof scalar === 'bigint')
        ) {
          results.push({ field: k, value: scalar, rule });
        }
        continue;
      }

      if (typeof val === 'object') {
        if (Array.isArray(val) || k === 'create' || k === 'update' || k === 'upsert' || k === 'data' || k === 'connectOrCreate' || k === 'updateMany') {
          walk(val, depth + 1);
        } else if (isPlainObject(val)) {
          if (val.create !== undefined) walk(val.create, depth + 1);
          if (isPlainObject(val.createMany) && val.createMany.data !== undefined) {
            walk(val.createMany.data, depth + 1);
          }
          if (val.connectOrCreate !== undefined) walk(val.connectOrCreate, depth + 1);
          if (val.update !== undefined) walk(val.update, depth + 1);
          if (val.updateMany !== undefined) walk(val.updateMany, depth + 1);
          if (val.upsert !== undefined) walk(val.upsert, depth + 1);
          if (val.data !== undefined) walk(val.data, depth + 1);
        }
      }
    }
  };

  walk(data, 0);
  return results;
}

const SCALAR_FK_RE = /([a-z0-9]Id|_id)$/;

export function findUndeclaredScalarFkFields(
  data: unknown,
  config: ResolvedScopeConfig,
  maxDepth = config.maxDepth
): Array<{ field: string; value: unknown }> {
  if (!config.strictForeignKeys || data === null || data === undefined) return [];
  const results: Array<{ field: string; value: unknown }> = [];
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth || node === null || node === undefined || typeof node !== 'object') return;
    if (seen.has(node as object)) return;
    seen.add(node as object);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
      return;
    }
    if (!isPlainObject(node)) return;

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (DANGEROUS_KEYS.has(k)) continue;
      const val = node[k];
      if (val === null || val === undefined) continue;

      if (
        SCALAR_FK_RE.test(k) &&
        k !== 'id' &&
        k !== config.tenantField &&
        k !== config.secondaryTenantField &&
        k !== config.actorField &&
        !config.foreignKeyMap[k] &&
        !config.allowedScalarIdFields?.has(k)
      ) {
        let scalar: unknown = val;
        if (isPlainObject(val) && 'set' in val) {
          scalar = val.set;
        }
        if (
          scalar !== null &&
          scalar !== undefined &&
          (typeof scalar === 'string' || typeof scalar === 'number' || typeof scalar === 'bigint')
        ) {
          results.push({ field: k, value: scalar });
        }
        continue;
      }

      if (typeof val === 'object') {
        if (Array.isArray(val) || k === 'create' || k === 'update' || k === 'upsert' || k === 'data' || k === 'connectOrCreate' || k === 'updateMany') {
          walk(val, depth + 1);
        } else if (isPlainObject(val)) {
          if (val.create !== undefined) walk(val.create, depth + 1);
          if (isPlainObject(val.createMany) && val.createMany.data !== undefined) {
            walk(val.createMany.data, depth + 1);
          }
          if (val.connectOrCreate !== undefined) walk(val.connectOrCreate, depth + 1);
          if (val.update !== undefined) walk(val.update, depth + 1);
          if (val.updateMany !== undefined) walk(val.updateMany, depth + 1);
          if (val.upsert !== undefined) walk(val.upsert, depth + 1);
          if (val.data !== undefined) walk(val.data, depth + 1);
        }
      }
    }
  };

  walk(data, 0);
  return results;
}

export function buildTenantPredicate(
  tenantField: string,
  activeTenantId: string,
  secondaryTenantField?: string,
  secondaryTenantId?: string
): Record<string, unknown> {
  if (secondaryTenantField && secondaryTenantId) {
    return {
      [tenantField]: activeTenantId,
      [secondaryTenantField]: secondaryTenantId,
    };
  }
  return { [tenantField]: activeTenantId };
}

function checkTenantValue(
  value: unknown,
  activeTenantId: string,
  fieldLabel: string
): SpoofCheckResult {
  if (value === undefined) {
    return { spoofed: false };
  }

  if (value === null) {
    return {
      spoofed: true,
      attemptedTenantId: null,
      reason: `Null ${fieldLabel} filter is forbidden inside a tenant-scoped query.`,
    };
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    if (value !== activeTenantId) {
      return {
        spoofed: true,
        attemptedTenantId: value,
        reason: `Cross-tenant spoof detected on "${fieldLabel}": attempted "${String(value)}", active is "${activeTenantId}".`,
      };
    }
    return { spoofed: false };
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const op = keys[i]!;
      if (DANGEROUS_KEYS.has(op)) {
        return {
          spoofed: true,
          attemptedTenantId: value,
          reason: `Forbidden prototype key "${op}" in ${fieldLabel} filter.`,
        };
      }

      if (FORBIDDEN_TENANT_OPERATORS.has(op)) {
        return {
          spoofed: true,
          attemptedTenantId: value,
          reason: `Operator "${op}" is forbidden on "${fieldLabel}" inside a tenant-scoped query.`,
        };
      }

      if (op === 'equals') {
        const eq = value[op];
        if (eq !== activeTenantId) {
          return {
            spoofed: true,
            attemptedTenantId: eq,
            reason: `Cross-tenant spoof via equals on "${fieldLabel}": attempted "${String(eq)}", active is "${activeTenantId}".`,
          };
        }
        continue;
      }

      if (op === 'in') {
        const list = value[op];
        if (!Array.isArray(list)) {
          return {
            spoofed: true,
            attemptedTenantId: list,
            reason: `Invalid "in" filter on "${fieldLabel}": expected an array.`,
          };
        }
        for (let j = 0; j < list.length; j++) {
          if (list[j] !== activeTenantId) {
            return {
              spoofed: true,
              attemptedTenantId: list[j],
              reason: `Cross-tenant spoof via "in" filter on "${fieldLabel}": attempted "${String(list[j])}", active is "${activeTenantId}".`,
            };
          }
        }
        continue;
      }

      return {
        spoofed: true,
        attemptedTenantId: value,
        reason: `Unsupported operator "${op}" on "${fieldLabel}".`,
      };
    }
    return { spoofed: false };
  }

  return {
    spoofed: true,
    attemptedTenantId: value,
    reason: `Unsupported non-primitive value on "${fieldLabel}".`,
  };
}

/**
 * Recursively inspects a `where` AST (including `AND`, `OR`, `NOT`, and nested relation filters)
 * for any attempt to query a tenant (or secondary tenant) other than the active context.
 * Fails closed if nesting exceeds `maxDepth`.
 */
export function inspectWhereForSpoofing(
  where: unknown,
  tenantField: string,
  activeTenantId: string,
  maxDepth = 12,
  secondaryTenantField?: string,
  secondaryTenantId?: string
): SpoofCheckResult {
  if (!isPlainObject(where) && !Array.isArray(where)) {
    return { spoofed: false };
  }

  const seenNormal = new WeakSet<object>();
  const seenInNot = new WeakSet<object>();

  function walk(node: unknown, depth: number, insideNot: boolean): SpoofCheckResult {
    if (depth > maxDepth) {
      return {
        spoofed: true,
        attemptedTenantId: node,
        reason: `Query filter nesting exceeded maxDepth (${maxDepth}); failing closed.`,
      };
    }

    const activeSeen = insideNot ? seenInNot : seenNormal;

    if (Array.isArray(node)) {
      if (activeSeen.has(node)) return { spoofed: false };
      activeSeen.add(node);
      for (let i = 0; i < node.length; i++) {
        const res = walk(node[i], depth + 1, insideNot);
        if (res.spoofed) return res;
      }
      return { spoofed: false };
    }

    if (!isPlainObject(node)) {
      return { spoofed: false };
    }

    if (activeSeen.has(node)) return { spoofed: false };
    activeSeen.add(node);

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const val = node[key];

      if (key === tenantField) {
        if (insideNot && val !== undefined) {
          return {
            spoofed: true,
            attemptedTenantId: val,
            reason: `Negated tenant filter inside NOT clause is forbidden for "${tenantField}".`,
          };
        }
        const check = checkTenantValue(val, activeTenantId, tenantField);
        if (check.spoofed) return check;
        continue;
      }

      if (secondaryTenantField && secondaryTenantId && key === secondaryTenantField) {
        if (insideNot && val !== undefined) {
          return {
            spoofed: true,
            attemptedTenantId: val,
            reason: `Negated secondary tenant filter inside NOT clause is forbidden for "${secondaryTenantField}".`,
          };
        }
        const check = checkTenantValue(val, secondaryTenantId, secondaryTenantField);
        if (check.spoofed) return check;
        continue;
      }

      const nextInsideNot = insideNot || key === 'NOT';

      if (DANGEROUS_KEYS.has(key)) {
        if (isPlainObject(val) || Array.isArray(val)) {
          const check = walk(val, depth + 1, nextInsideNot);
          if (check.spoofed) return check;
        }
        continue;
      }

      if (isPlainObject(val) || Array.isArray(val)) {
        const res = walk(val, depth + 1, nextInsideNot);
        if (res.spoofed) return res;
      }
    }

    return { spoofed: false };
  }

  return walk(where, 0, false);
}

/**
 * Wraps an arbitrary `where` clause in a strict `AND` with the active tenant predicate.
 * Never mutates the caller's `where` object.
 */
export function wrapWhereStrict(
  where: unknown,
  tenantField: string,
  activeTenantId: string,
  secondaryTenantField?: string,
  secondaryTenantId?: string
): Record<string, unknown> {
  const predicate = buildTenantPredicate(
    tenantField,
    activeTenantId,
    secondaryTenantField,
    secondaryTenantId
  );

  if (!isPlainObject(where)) {
    return predicate;
  }

  const cloned = shallowCloneSafe(where);
  if (Object.keys(cloned).length === 0) {
    return predicate;
  }

  return {
    AND: [cloned, predicate],
  };
}

/**
 * Preserves top-level unique selector fields (e.g., `id`) required by Prisma's
 * `WhereUniqueInput` (`update`, `delete`, `upsert`), appending the tenant predicate
 * into top-level `AND`.
 */
export function wrapWhereUniqueStrict(
  where: unknown,
  tenantField: string,
  activeTenantId: string,
  secondaryTenantField?: string,
  secondaryTenantId?: string
): Record<string, unknown> {
  const predicate = buildTenantPredicate(
    tenantField,
    activeTenantId,
    secondaryTenantField,
    secondaryTenantId
  );

  if (!isPlainObject(where)) {
    return predicate;
  }

  const cloned = shallowCloneSafe(where);
  const existingAnd = cloned.AND;
  if (existingAnd === undefined) {
    cloned.AND = [predicate];
  } else if (Array.isArray(existingAnd)) {
    cloned.AND = [...existingAnd, predicate];
  } else {
    cloned.AND = [existingAnd, predicate];
  }
  return cloned;
}

/**
 * Recursively scopes Prisma relation filter clauses (`is`, `isNot`, `some`, `every`, `none`)
 * inside a `where` tree so related-table predicates cannot act as cross-tenant filter oracles.
 * Never mutates the caller's `where` object.
 */
export function guardRelationFiltersInWhere(
  where: unknown,
  config: ResolvedScopeConfig,
  activeTenantId: string,
  secondaryTenantId?: string,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (!isPlainObject(where) || depth > config.maxDepth || seen.has(where)) {
    return where;
  }
  seen.add(where);

  const keys = Object.keys(where);
  let mutated = false;
  let out: Record<string, unknown> | undefined;

  const ensureOut = (): Record<string, unknown> => {
    if (!out) out = shallowCloneSafe(where);
    mutated = true;
    return out;
  };

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (DANGEROUS_KEYS.has(k)) continue;
    const val = where[k];

    if (k === 'AND' || k === 'OR' || k === 'NOT') {
      if (Array.isArray(val)) {
        let arrChanged = false;
        const nextArr = val.map((item) => {
          const nextItem = guardRelationFiltersInWhere(
            item,
            config,
            activeTenantId,
            secondaryTenantId,
            depth + 1,
            seen
          );
          if (nextItem !== item) arrChanged = true;
          return nextItem;
        });
        if (arrChanged) {
          ensureOut()[k] = nextArr;
        }
      } else if (isPlainObject(val)) {
        const nextVal = guardRelationFiltersInWhere(
          val,
          config,
          activeTenantId,
          secondaryTenantId,
          depth + 1,
          seen
        );
        if (nextVal !== val) {
          ensureOut()[k] = nextVal;
        }
      }
      continue;
    }

    if (!isPlainObject(val)) continue;

    const target = config.relationMap[k];
    if (target && !isModelScoped(target.model, config)) {
      continue;
    }

    const valKeys = Object.keys(val);
    if (valKeys.length === 0) continue;

    const isMappedScoped = Boolean(target && isModelScoped(target.model, config));
    const isUnmappedRelFilter =
      !target && valKeys.every((vk) => RELATION_FILTER_VERBS.has(vk));

    if (isMappedScoped && target?.kind === 'one' && valKeys.some((vk) => !RELATION_FILTER_VERBS.has(vk))) {
      const inner = guardRelationFiltersInWhere(
        val,
        config,
        activeTenantId,
        secondaryTenantId,
        depth + 1,
        seen
      );
      ensureOut()[k] = wrapWhereStrict(
        inner,
        config.tenantField,
        activeTenantId,
        config.secondaryTenantField,
        secondaryTenantId
      );
      continue;
    }

    if (isMappedScoped || isUnmappedRelFilter) {
      let relChanged = false;
      const nextRel = shallowCloneSafe(val);
      for (let j = 0; j < valKeys.length; j++) {
        const op = valKeys[j]!;
        if (!RELATION_FILTER_VERBS.has(op)) continue;
        const sub = val[op];
        // Leave `is: null` / `isNot: null` untouched
        if (!isPlainObject(sub)) continue;
        const inner = guardRelationFiltersInWhere(
          sub,
          config,
          activeTenantId,
          secondaryTenantId,
          depth + 1,
          seen
        );
        nextRel[op] = wrapWhereStrict(
          inner,
          config.tenantField,
          activeTenantId,
          config.secondaryTenantField,
          secondaryTenantId
        );
        relChanged = true;
      }
      if (relChanged) {
        ensureOut()[k] = nextRel;
      }
    }
  }

  return mutated && out ? out : where;
}

/**
 * Returns true if `args.include` or `args.select` references any relation mapped
 * with `kind: 'one'` pointing to a scoped model (requiring post-query ownership check).
 */
export function hasScopedToOneSelection(
  args: Record<string, unknown>,
  config: ResolvedScopeConfig,
  depth = 0
): boolean {
  if (depth > config.maxDepth) return false;
  for (const field of ['include', 'select'] as const) {
    const map = args[field];
    if (!isPlainObject(map)) continue;
    for (const [key, val] of Object.entries(map)) {
      if (!val) continue;
      const target = config.relationMap[key];
      if (target && target.kind === 'one' && isModelScoped(target.model, config)) {
        return true;
      }
      if (isPlainObject(val) && hasScopedToOneSelection(val, config, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strips injected nested fields (such as `['customer', 'tenantId']`) from query results
 * without mutating untouched objects.
 */
export function stripInjectedPaths<T>(
  result: T,
  paths: readonly (readonly string[])[]
): T {
  if (paths.length === 0 || result === null || result === undefined) {
    return result;
  }

  const stripPath = (node: unknown, segments: readonly string[], idx: number): unknown => {
    if (node === null || node === undefined) return node;
    if (Array.isArray(node)) {
      return node.map((item) => stripPath(item, segments, idx));
    }
    if (!isPlainObject(node)) return node;

    const key = segments[idx];
    if (key === undefined || !Object.prototype.hasOwnProperty.call(node, key)) {
      return node;
    }

    const cloned = { ...node };
    if (idx === segments.length - 1) {
      delete cloned[key];
      return cloned;
    }

    cloned[key] = stripPath(cloned[key], segments, idx + 1);
    return cloned;
  };

  let current: unknown = result;
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]!;
    if (p.length > 0) {
      current = stripPath(current, p, 0);
    }
  }
  return current as T;
}

/**
 * Recursively walks `args.include` and `args.select`, injecting strict tenant `where`
 * filters into every to-many relation mapped to a scoped model in `config.relationMap`.
 * For `kind: 'one'` relations: skips invalid `{ where }`, injects `tenantField` (and
 * `secondaryTenantField` if active) into explicit nested `select` blocks when omitted,
 * and records paths in `tracker` for fail-closed post-query verification and stripping.
 */
export function guardNestedRelations(
  args: Record<string, unknown>,
  config: ResolvedScopeConfig,
  activeTenantId: string,
  secondaryTenantId?: string,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  contextMeta?: { readonly model?: string; readonly operation?: string },
  tracker?: NestedToOneTracker,
  currentPath: readonly string[] = []
): Record<string, unknown> {
  if (depth > config.maxDepth || seen.has(args)) {
    return args;
  }
  seen.add(args);

  const hasInclude = isPlainObject(args.include);
  const hasSelect = isPlainObject(args.select);
  if (!hasInclude && !hasSelect) {
    return args;
  }

  const out = shallowCloneSafe(args);

  const processSelectionMap = (
    selectionObj: Record<string, unknown>
  ): Record<string, unknown> => {
    const nextMap: Record<string, unknown> = {};
    const keys = Object.keys(selectionObj);

    for (let i = 0; i < keys.length; i++) {
      const relKey = keys[i]!;
      if (DANGEROUS_KEYS.has(relKey)) continue;

      const relVal = selectionObj[relKey];
      const target = config.relationMap[relKey];
      const scoped = target ? isModelScoped(target.model, config) : false;
      const relPath = [...currentPath, relKey];

      if (scoped && target) {
        if (target.kind === 'one') {
          if (relVal === true || isPlainObject(relVal)) {
            tracker?.requiredPaths.push(relPath);
          }

          if (isPlainObject(relVal)) {
            let nextRel = shallowCloneSafe(relVal);
            if (relVal.where !== undefined) {
              const spoof = inspectWhereForSpoofing(
                relVal.where,
                config.tenantField,
                activeTenantId,
                config.maxDepth - depth,
                config.secondaryTenantField,
                secondaryTenantId
              );
              if (spoof.spoofed) {
                const event: ViolationEvent = {
                  code: 'CROSS_TENANT_SPOOF',
                  mode: config.mode,
                  model: target.model,
                  operation: contextMeta?.operation,
                  expectedTenantId: activeTenantId,
                  attemptedTenantId: spoof.attemptedTenantId,
                  message: spoof.reason ?? 'Cross-tenant spoof in nested to-one relation filter.',
                  stack: new Error().stack,
                };
                config.onViolation?.(event);
                if (config.mode === 'enforce') {
                  throw new CrossTenantSpoofError(event.message, {
                    model: target.model,
                    operation: contextMeta?.operation,
                    expectedTenantId: activeTenantId,
                    attemptedTenantId: spoof.attemptedTenantId,
                  });
                }
              }
            }

            if (config.mode === 'enforce' && isPlainObject(nextRel.select)) {
              const nextSelect = shallowCloneSafe(nextRel.select);
              if (!nextSelect[config.tenantField]) {
                nextSelect[config.tenantField] = true;
                tracker?.injectedFieldPaths.push([...relPath, config.tenantField]);
              }
              if (
                config.secondaryTenantField &&
                secondaryTenantId &&
                !nextSelect[config.secondaryTenantField]
              ) {
                nextSelect[config.secondaryTenantField] = true;
                tracker?.injectedFieldPaths.push([...relPath, config.secondaryTenantField]);
              }
              nextRel.select = nextSelect;
            }

            if (depth + 1 <= config.maxDepth) {
              nextRel = guardNestedRelations(
                nextRel,
                config,
                activeTenantId,
                secondaryTenantId,
                depth + 1,
                seen,
                { model: target.model, operation: contextMeta?.operation },
                tracker,
                relPath
              );
            }
            nextMap[relKey] = nextRel;
            continue;
          }
          nextMap[relKey] = relVal;
          continue;
        }

        // kind === 'many'
        if (relVal === true) {
          nextMap[relKey] =
            config.mode === 'enforce'
              ? {
                  where: buildTenantPredicate(
                    config.tenantField,
                    activeTenantId,
                    config.secondaryTenantField,
                    secondaryTenantId
                  ),
                }
              : relVal;
          continue;
        }

        if (isPlainObject(relVal)) {
          const spoof = inspectWhereForSpoofing(
            relVal.where,
            config.tenantField,
            activeTenantId,
            config.maxDepth - depth,
            config.secondaryTenantField,
            secondaryTenantId
          );
          if (spoof.spoofed) {
            const event: ViolationEvent = {
              code: 'CROSS_TENANT_SPOOF',
              mode: config.mode,
              model: target.model,
              operation: contextMeta?.operation,
              expectedTenantId: activeTenantId,
              attemptedTenantId: spoof.attemptedTenantId,
              message: spoof.reason ?? 'Cross-tenant spoof in nested relation filter.',
              stack: new Error().stack,
            };
            config.onViolation?.(event);
            if (config.mode === 'enforce') {
              throw new CrossTenantSpoofError(event.message, {
                model: target.model,
                operation: contextMeta?.operation,
                expectedTenantId: activeTenantId,
                attemptedTenantId: spoof.attemptedTenantId,
              });
            }
          }

          let nextRel = shallowCloneSafe(relVal);
          if (config.mode === 'enforce') {
            const scopedRelWhere =
              relVal.where !== undefined
                ? guardRelationFiltersInWhere(
                    relVal.where,
                    config,
                    activeTenantId,
                    secondaryTenantId,
                    depth + 1,
                    seen
                  )
                : relVal.where;
            nextRel.where = wrapWhereStrict(
              scopedRelWhere,
              config.tenantField,
              activeTenantId,
              config.secondaryTenantField,
              secondaryTenantId
            );
          }
          if (depth + 1 <= config.maxDepth) {
            nextRel = guardNestedRelations(
              nextRel,
              config,
              activeTenantId,
              secondaryTenantId,
              depth + 1,
              seen,
              { model: target.model, operation: contextMeta?.operation },
              tracker,
              relPath
            );
          }
          nextMap[relKey] = nextRel;
          continue;
        }
      } else if (
        isPlainObject(relVal) &&
        (isPlainObject(relVal.include) || isPlainObject(relVal.select))
      ) {
        nextMap[relKey] = guardNestedRelations(
          relVal,
          config,
          activeTenantId,
          secondaryTenantId,
          depth + 1,
          seen,
          { model: target?.model, operation: contextMeta?.operation },
          tracker,
          relPath
        );
        continue;
      }

      nextMap[relKey] = relVal;
    }

    return nextMap;
  };

  if (hasInclude) {
    out.include = processSelectionMap(args.include as Record<string, unknown>);
  }
  if (hasSelect) {
    out.select = processSelectionMap(args.select as Record<string, unknown>);
  }

  return out;
}

function extractAssignedTenantValue(raw: unknown): { readonly present: boolean; readonly value: unknown } {
  if (raw === undefined) {
    return { present: false, value: undefined };
  }
  if (isPlainObject(raw) && Object.prototype.hasOwnProperty.call(raw, 'set')) {
    return { present: true, value: raw.set };
  }
  return { present: true, value: raw };
}

function checkFieldReassignment(
  row: Record<string, unknown>,
  field: string,
  expected: string,
  options?: GuardWriteOptions
): boolean {
  const extracted = extractAssignedTenantValue(row[field]);
  if (!extracted.present) return false;
  if (extracted.value !== expected) {
    const mode = options?.mode ?? 'enforce';
    const message = `Write tenant spoof detected: payload sets ${field}="${String(extracted.value)}", active is "${expected}".`;
    const event: ViolationEvent = {
      code: 'CROSS_TENANT_SPOOF',
      mode,
      model: options?.model,
      operation: options?.operation,
      expectedTenantId: expected,
      attemptedTenantId: extracted.value,
      message,
      stack: new Error().stack,
    };
    options?.onViolation?.(event);
    if (mode === 'enforce') {
      throw new CrossTenantSpoofError(message, {
        model: options?.model,
        operation: options?.operation,
        expectedTenantId: expected,
        attemptedTenantId: extracted.value,
      });
    }
    return true;
  }
  return false;
}

function guardNestedWriteOperation(
  relWrite: Record<string, unknown>,
  tenantField: string,
  activeTenantId: string,
  options: GuardWriteOptions,
  depth: number
): Record<string, unknown> {
  const maxDepth = options.maxDepth ?? 12;
  if (depth > maxDepth) {
    const mode = options.mode ?? 'enforce';
    const message = `Nested write exceeded maxDepth (${maxDepth}); failing closed.`;
    options.onViolation?.({
      code: 'CROSS_TENANT_SPOOF',
      mode,
      model: options.model,
      operation: options.operation,
      expectedTenantId: activeTenantId,
      message,
      stack: new Error().stack,
    });
    if (mode === 'enforce') {
      throw new CrossTenantSpoofError(message, {
        model: options.model,
        operation: options.operation,
        expectedTenantId: activeTenantId,
      });
    }
    return relWrite;
  }

  const mode = options.mode ?? 'enforce';
  const out = shallowCloneSafe(relWrite);

  const inspectNestedWhere = (where: unknown): void => {
    const spoof = inspectWhereForSpoofing(
      where,
      tenantField,
      activeTenantId,
      maxDepth - depth,
      options.secondaryTenantField,
      options.secondaryTenantId
    );
    if (spoof.spoofed) {
      const event: ViolationEvent = {
        code: 'CROSS_TENANT_SPOOF',
        mode,
        model: options.model,
        operation: options.operation,
        expectedTenantId: activeTenantId,
        attemptedTenantId: spoof.attemptedTenantId,
        message: spoof.reason ?? 'Cross-tenant spoof in nested write where clause.',
        stack: new Error().stack,
      };
      options.onViolation?.(event);
      if (mode === 'enforce') {
        throw new CrossTenantSpoofError(event.message, {
          model: options.model,
          operation: options.operation,
          expectedTenantId: activeTenantId,
          attemptedTenantId: spoof.attemptedTenantId,
        });
      }
    }
  };

  const guardUniqueWhereItem = (item: unknown): unknown => {
    if (!isPlainObject(item)) return item;
    inspectNestedWhere(item);
    if (mode === 'enforce') {
      return wrapWhereUniqueStrict(
        item,
        tenantField,
        activeTenantId,
        options.secondaryTenantField,
        options.secondaryTenantId
      );
    }
    return item;
  };

  if (out.create !== undefined) {
    out.create = guardWriteData(out.create, tenantField, activeTenantId, options, depth + 1);
  }

  if (isPlainObject(out.createMany) && out.createMany.data !== undefined) {
    out.createMany = {
      ...shallowCloneSafe(out.createMany),
      data: guardWriteData(out.createMany.data, tenantField, activeTenantId, options, depth + 1),
    };
  }

  if (out.connect !== undefined) {
    out.connect = Array.isArray(out.connect)
      ? out.connect.map(guardUniqueWhereItem)
      : guardUniqueWhereItem(out.connect);
  }

  if (out.connectOrCreate !== undefined) {
    const handleConnectOrCreate = (item: unknown): unknown => {
      if (!isPlainObject(item)) return item;
      const nextItem = shallowCloneSafe(item);
      if (nextItem.where !== undefined) {
        nextItem.where = guardUniqueWhereItem(nextItem.where);
      }
      if (nextItem.create !== undefined) {
        nextItem.create = guardWriteData(
          nextItem.create,
          tenantField,
          activeTenantId,
          options,
          depth + 1
        );
      }
      return nextItem;
    };
    out.connectOrCreate = Array.isArray(out.connectOrCreate)
      ? out.connectOrCreate.map(handleConnectOrCreate)
      : handleConnectOrCreate(out.connectOrCreate);
  }

  if (out.set !== undefined) {
    out.set = Array.isArray(out.set)
      ? out.set.map(guardUniqueWhereItem)
      : guardUniqueWhereItem(out.set);
  }

  if (out.disconnect !== undefined && typeof out.disconnect !== 'boolean') {
    out.disconnect = Array.isArray(out.disconnect)
      ? out.disconnect.map(guardUniqueWhereItem)
      : guardUniqueWhereItem(out.disconnect);
  }

  if (out.update !== undefined) {
    const handleSingleUpdate = (u: unknown): unknown => {
      if (!isPlainObject(u)) return u;
      const nextU = shallowCloneSafe(u);
      if (nextU.where !== undefined || nextU.data !== undefined) {
        if (nextU.where !== undefined) {
          nextU.where = guardUniqueWhereItem(nextU.where);
        }
        if (nextU.data !== undefined) {
          nextU.data = guardMutationData(nextU.data, tenantField, activeTenantId, options, depth + 1);
        }
        return nextU;
      }
      return guardMutationData(nextU, tenantField, activeTenantId, options, depth + 1);
    };
    out.update = Array.isArray(out.update) ? out.update.map(handleSingleUpdate) : handleSingleUpdate(out.update);
  }

  if (out.updateMany !== undefined) {
    const handleManyUpdate = (u: unknown): unknown => {
      if (!isPlainObject(u)) return u;
      const nextU = shallowCloneSafe(u);
      inspectNestedWhere(nextU.where);
      if (mode === 'enforce') {
        nextU.where = wrapWhereStrict(
          nextU.where,
          tenantField,
          activeTenantId,
          options.secondaryTenantField,
          options.secondaryTenantId
        );
      }
      if (nextU.data !== undefined) {
        nextU.data = guardMutationData(nextU.data, tenantField, activeTenantId, options, depth + 1);
      }
      return nextU;
    };
    out.updateMany = Array.isArray(out.updateMany)
      ? out.updateMany.map(handleManyUpdate)
      : handleManyUpdate(out.updateMany);
  }

  if (out.upsert !== undefined) {
    const handleUpsert = (u: unknown): unknown => {
      if (!isPlainObject(u)) return u;
      const nextU = shallowCloneSafe(u);
      if (nextU.where !== undefined) {
        nextU.where = guardUniqueWhereItem(nextU.where);
      }
      if (nextU.create !== undefined) {
        nextU.create = guardWriteData(nextU.create, tenantField, activeTenantId, options, depth + 1);
      }
      if (nextU.update !== undefined) {
        nextU.update = guardMutationData(nextU.update, tenantField, activeTenantId, options, depth + 1);
      }
      return nextU;
    };
    out.upsert = Array.isArray(out.upsert) ? out.upsert.map(handleUpsert) : handleUpsert(out.upsert);
  }

  if (out.delete !== undefined && typeof out.delete !== 'boolean') {
    out.delete = Array.isArray(out.delete)
      ? out.delete.map(guardUniqueWhereItem)
      : guardUniqueWhereItem(out.delete);
  }

  if (out.deleteMany !== undefined) {
    const handleDeleteMany = (d: unknown): unknown => {
      if (!isPlainObject(d)) return d;
      inspectNestedWhere(d);
      if (mode === 'enforce') {
        return wrapWhereStrict(
          d,
          tenantField,
          activeTenantId,
          options.secondaryTenantField,
          options.secondaryTenantId
        );
      }
      return d;
    };
    out.deleteMany = Array.isArray(out.deleteMany)
      ? out.deleteMany.map(handleDeleteMany)
      : handleDeleteMany(out.deleteMany);
  }

  return out;
}

function hasNestedWriteVerb(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    if (NESTED_WRITE_VERBS.has(keys[i]!)) {
      return true;
    }
  }
  return false;
}

function processNestedRelationWrites(
  cloned: Record<string, unknown>,
  tenantField: string,
  activeTenantId: string,
  options: GuardWriteOptions | undefined,
  depth: number
): Record<string, unknown> {
  const relationMap = options?.relationMap ?? options?.config?.relationMap;
  const keys = Object.keys(cloned);

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k === tenantField || k === options?.secondaryTenantField) continue;
    const val = cloned[k];
    if (!isPlainObject(val)) continue;

    const target = relationMap?.[k];
    if (target) {
      if (options?.config && !isModelScoped(target.model, options.config)) {
        continue;
      }
      cloned[k] = guardNestedWriteOperation(
        val,
        tenantField,
        activeTenantId,
        { ...options, model: target.model },
        depth + 1
      );
      continue;
    }

    // Fail-safe default: guard unmapped nested relation writes if object contains nested write verbs
    if (hasNestedWriteVerb(val)) {
      cloned[k] = guardNestedWriteOperation(
        val,
        tenantField,
        activeTenantId,
        options ?? {},
        depth + 1
      );
    }
  }
  return cloned;
}

/**
 * Validates and stamps `data` payloads for `create` / `createMany` / `createManyAndReturn`.
 * Rejects any record whose `tenantField` or `secondaryTenantField` (including `{ set }` wrappers)
 * mismatches the active context, and guards nested relation writes.
 */
export function guardWriteData(
  data: unknown,
  tenantField: string,
  activeTenantId: string,
  options?: GuardWriteOptions,
  depth = 0
): unknown {
  const secondaryField = options?.secondaryTenantField;
  const secondaryId = options?.secondaryTenantId;

  const processRow = (row: unknown): unknown => {
    if (!isPlainObject(row)) return row;

    const spoofedPrimary = checkFieldReassignment(row, tenantField, activeTenantId, options);
    const spoofedSecondary =
      secondaryField && secondaryId
        ? checkFieldReassignment(row, secondaryField, secondaryId, options)
        : false;

    const cloned = shallowCloneSafe(row);
    if (!spoofedPrimary) {
      cloned[tenantField] = activeTenantId;
    }
    if (!spoofedSecondary && secondaryField && secondaryId) {
      cloned[secondaryField] = secondaryId;
    }

    return processNestedRelationWrites(cloned, tenantField, activeTenantId, options, depth);
  };

  if (Array.isArray(data)) {
    return data.map(processRow);
  }
  return processRow(data);
}

/**
 * Validates `data` payloads for `update` / `updateMany` / `upsert.update`.
 * Blocks reassignment of `tenantField` or `secondaryTenantField` (including `{ set }` wrappers)
 * and guards nested relation writes without forcibly stamping unrelated update fields.
 */
export function guardNestedRelationWritesOnly(
  data: unknown,
  tenantField: string,
  activeTenantId: string,
  options: GuardWriteOptions = {},
  depth = 0
): unknown {
  if (Array.isArray(data)) {
    return data.map((item) =>
      guardNestedRelationWritesOnly(item, tenantField, activeTenantId, options, depth)
    );
  }
  if (!isPlainObject(data)) {
    return data;
  }
  const cloned = shallowCloneSafe(data);
  processNestedRelationWrites(cloned, tenantField, activeTenantId, options, depth);
  return cloned;
}

export function guardMutationData(
  data: unknown,
  tenantField: string,
  activeTenantId: string,
  options?: GuardWriteOptions,
  depth = 0
): unknown {
  if (!isPlainObject(data)) return data;

  checkFieldReassignment(data, tenantField, activeTenantId, options);
  if (options?.secondaryTenantField && options.secondaryTenantId) {
    checkFieldReassignment(data, options.secondaryTenantField, options.secondaryTenantId, options);
  }

  const cloned = shallowCloneSafe(data);
  return processNestedRelationWrites(cloned, tenantField, activeTenantId, options, depth);
}

/**
 * Post-query / post-cache ownership verification.
 * Recursively checks single records, arrays, and nested relations for cross-tenant leakage
 * across both `tenantField` and optional `secondaryTenantField`.
 * Fails closed when nesting exceeds `maxDepth`, when `requireTenantField` is set and missing,
 * or when a non-null record at any `requiredTenantPaths` location lacks `tenantField`.
 */
export function assertOwnership<T>(
  result: T,
  tenantField: string,
  activeTenantId: string,
  options?: AssertOwnershipOptions
): T {
  if (result === null || result === undefined) {
    return result;
  }

  const maxDepth = options?.maxDepth ?? 12;
  const mode = options?.mode ?? 'enforce';
  const secondaryField = options?.secondaryTenantField;
  const secondaryId = options?.secondaryTenantId;
  const requireField = options?.requireTenantField ?? false;
  const seen = new WeakSet<object>();

  const fail = (message: string, attemptedTenantId?: unknown): void => {
    const event: ViolationEvent = {
      code: 'OWNERSHIP_MISMATCH',
      mode,
      model: options?.model,
      operation: options?.operation,
      expectedTenantId: activeTenantId,
      attemptedTenantId,
      message,
      stack: new Error().stack,
    };
    options?.onViolation?.(event);
    if (mode === 'enforce') {
      throw new OwnershipMismatchError(message, {
        model: options?.model,
        operation: options?.operation,
        expectedTenantId: activeTenantId,
        attemptedTenantId,
      });
    }
  };

  function checkRequiredNode(node: Record<string, unknown>, pathLabel: string): void {
    const hasPrimary = Object.prototype.hasOwnProperty.call(node, tenantField);
    if (!hasPrimary || node[tenantField] === undefined) {
      fail(
        `Ownership verification failed closed: nested relation "${pathLabel}" is missing required tenant field "${tenantField}".`,
        undefined
      );
      return;
    }
    if (node[tenantField] !== activeTenantId) {
      fail(
        `Ownership mismatch on "${pathLabel}": record carries ${tenantField}="${String(node[tenantField])}", expected "${activeTenantId}".`,
        node[tenantField]
      );
      return;
    }
    if (secondaryField && secondaryId) {
      const hasSecondary = Object.prototype.hasOwnProperty.call(node, secondaryField);
      if (!hasSecondary || node[secondaryField] === undefined) {
        fail(
          `Ownership verification failed closed: nested relation "${pathLabel}" is missing required secondary tenant field "${secondaryField}".`,
          undefined
        );
        return;
      }
      if (node[secondaryField] !== secondaryId) {
        fail(
          `Ownership mismatch on "${pathLabel}": record carries ${secondaryField}="${String(node[secondaryField])}", expected "${secondaryId}".`,
          node[secondaryField]
        );
      }
    }
  }

  function verifyRequiredPath(node: unknown, segments: readonly string[], idx: number): void {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        verifyRequiredPath(node[i], segments, idx);
      }
      return;
    }
    if (!isPlainObject(node)) return;

    if (idx === segments.length) {
      checkRequiredNode(node, segments.join('.'));
      return;
    }

    const key = segments[idx]!;
    if (Object.prototype.hasOwnProperty.call(node, key)) {
      verifyRequiredPath(node[key], segments, idx + 1);
    }
  }

  function walk(node: unknown, depth: number, isRootRecord: boolean): void {
    if (node === null || node === undefined) {
      return;
    }

    if (depth > maxDepth) {
      fail(`Ownership verification nesting exceeded maxDepth (${maxDepth}); failing closed.`, node);
      return;
    }

    if (Array.isArray(node)) {
      if (seen.has(node)) return;
      seen.add(node);
      for (let i = 0; i < node.length; i++) {
        walk(node[i], depth + 1, isRootRecord);
      }
      return;
    }

    if (!isPlainObject(node)) {
      return;
    }

    if (seen.has(node)) return;
    seen.add(node);

    const hasPrimary = Object.prototype.hasOwnProperty.call(node, tenantField);
    if (hasPrimary) {
      const rowTenant = node[tenantField];
      if (rowTenant !== undefined && rowTenant !== activeTenantId) {
        fail(
          `Ownership mismatch: record carries ${tenantField}="${String(rowTenant)}", expected "${activeTenantId}".`,
          rowTenant
        );
        return;
      }
    } else if (requireField && isRootRecord) {
      fail(
        `Ownership verification failed closed: record is missing required tenant field "${tenantField}".`,
        undefined
      );
      return;
    }

    if (secondaryField && secondaryId) {
      const hasSecondary = Object.prototype.hasOwnProperty.call(node, secondaryField);
      if (hasSecondary) {
        const rowSecondary = node[secondaryField];
        if (rowSecondary !== undefined && rowSecondary !== secondaryId) {
          fail(
            `Ownership mismatch: record carries ${secondaryField}="${String(rowSecondary)}", expected "${secondaryId}".`,
            rowSecondary
          );
          return;
        }
      } else if (requireField && isRootRecord) {
        fail(
          `Ownership verification failed closed: record is missing required secondary tenant field "${secondaryField}".`,
          undefined
        );
        return;
      }
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k === tenantField || k === secondaryField || DANGEROUS_KEYS.has(k)) continue;
      const val = node[k];
      if (Array.isArray(val) || isPlainObject(val)) {
        walk(val, depth + 1, false);
      }
    }
  }

  walk(result, 0, true);

  if (options?.requiredTenantPaths) {
    for (let i = 0; i < options.requiredTenantPaths.length; i++) {
      const path = options.requiredTenantPaths[i]!;
      if (path.length > 0) {
        verifyRequiredPath(result, path, 0);
      }
    }
  }

  return result;
}
