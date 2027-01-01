import {
  BypassAuditError,
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
} from './errors.js';
import type { SchemaInfo, SchemaRelation } from './schema.js';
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

const NOT_A_PLAIN_FILTER = 'Query filter must be a plain object; failing closed.';

const RELATION_FILTER_VERBS = new Set(['is', 'isNot', 'some', 'every', 'none']);

/** Custom settings are always `namespace.name`; built-ins such as `role` or `search_path` must never match. */
export const PG_SETTING_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*$/;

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
  /** Rows are plain column maps (Drizzle): never interpret a value as a nested relation write. */
  readonly flat?: boolean;
  /** The caller looks up rows behind root-level `set` and to-one `upsert` first (see `relationsToLookUp`). */
  readonly lookups?: boolean;
  readonly onViolation?: (event: ViolationEvent) => void;
}

export interface NestedRelationOptions {
  readonly model?: string;
  readonly operation?: string;
  readonly tracker?: NestedToOneTracker;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Prisma values that are class instances but not containers: Decimal, DbNull/JsonNull, FieldRef, Skip. */
function isAtomicInstance(value: object): boolean {
  const v = value as Record<string, unknown>;
  return (
    typeof v.toFixed === 'function' ||
    typeof v._getName === 'function' ||
    (typeof v.modelName === 'string' &&
      typeof v.typeName === 'string' &&
      typeof v.name === 'string') ||
    value.constructor?.name === 'Skip'
  );
}

/**
 * Reads caller-supplied query args exactly once into fresh plain objects, so getters, proxies and
 * class instances cannot show one value to the guard and another to the ORM.
 */
export function materialize(value: unknown, ancestors: Set<object> = new Set()): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (value instanceof Date) return new Date(value.getTime());
  const plain = isPlainObject(value);
  if (!plain && !Array.isArray(value) && isAtomicInstance(value)) return value;
  if (ancestors.has(value)) {
    throw new CrossTenantSpoofError('Cyclic query arguments cannot be verified; failing closed.');
  }
  ancestors.add(value);
  let out: unknown;
  if (Array.isArray(value)) {
    out = Array.from({ length: value.length }, (_, i) => materialize(value[i], ancestors));
  } else {
    const copy: Record<string, unknown> = {};
    const source = value as Record<string, unknown>;
    const keys = plain ? Object.keys(source) : enumerableKeys(source);
    for (const key of keys) {
      const item = materialize(source[key], ancestors);
      if (key === '__proto__') {
        // Plain assignment would set the prototype and hide the key from the spoof check.
        Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true });
      } else {
        copy[key] = item;
      }
    }
    out = copy;
  }
  ancestors.delete(value);
  return out;
}

function enumerableKeys(value: object): string[] {
  const keys: string[] = [];
  // for..in on purpose: ORMs also read inherited properties of class instances.
  for (const key in value) keys.push(key);
  return keys;
}

/** One-level version of `materialize` for a single row: values are kept as they are. */
function toPlainRow(row: unknown): Record<string, unknown> | undefined {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined;
  if (isPlainObject(row)) return shallowCloneSafe(row);
  const source = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of enumerableKeys(source)) {
    if (!DANGEROUS_KEYS.has(key)) out[key] = source[key];
  }
  return out;
}

interface ViolationTarget {
  readonly mode: ScopeMode;
  readonly model?: string;
  readonly operation?: string;
  readonly onViolation?: (event: ViolationEvent) => void;
}

/** Reports a violation and, in enforce mode, throws. */
function raise(
  target: ViolationTarget,
  code: 'CROSS_TENANT_SPOOF' | 'MISSING_CONTEXT',
  message: string,
  expectedTenantId?: string,
  attemptedTenantId?: unknown
): void {
  const { mode, model, operation } = target;
  target.onViolation?.({
    code,
    mode,
    model,
    operation,
    expectedTenantId,
    attemptedTenantId,
    message,
    stack: new Error().stack,
  });
  if (mode === 'enforce') {
    const ErrorClass =
      code === 'MISSING_CONTEXT' ? MissingScopeContextError : CrossTenantSpoofError;
    throw new ErrorClass(message, { model, operation, expectedTenantId, attemptedTenantId });
  }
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

export function resolveScopeConfig(
  config: ScopeConfig = {},
  schema?: SchemaInfo
): ResolvedScopeConfig {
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

  const normalizedRelations: Record<string, ResolvedRelationTarget> = Object.create(null);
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

  const normalizedFks: Record<string, ResolvedForeignKeyRule> = Object.create(null);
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
    ...(schema ? { schema } : {}),
    ...(config.tenantRelation !== undefined ? { tenantRelation: config.tenantRelation } : {}),
    foreignKeyMap: normalizedFks,
    strictForeignKeys: config.strictForeignKeys ?? false,
    ...(config.allowedScalarIdFields
      ? { allowedScalarIdFields: new Set(config.allowedScalarIdFields) }
      : {}),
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
  if (config.scopedModels && !config.scopedModels.has(normalized)) return false;
  return !(config.actorPass && config.schema?.hasField(normalized, config.tenantField) === false);
}

/** Nested relations are enforced when either the root operation or the related model is. */
function modeFor(config: ResolvedScopeConfig, model: string | undefined): ScopeMode {
  return config.mode === 'enforce' ? 'enforce' : resolveEffectiveMode(model, config);
}

/**
 * Resolves what `field` is on `model`: a relation, a known scalar (`null`) or unknown (`undefined`).
 * The generated Prisma schema wins over `relationMap`, which is keyed by field name only.
 */
function relationOf(
  config: ResolvedScopeConfig,
  model: string | undefined,
  field: string,
  operation?: string
): ResolvedRelationTarget | null | undefined {
  const known = config.schema?.relation(model, field);
  const mapped = config.relationMap[field];
  const rel: ResolvedRelationTarget | null | undefined = known
    ? { model: known.model, kind: known.kind ?? mapped?.kind ?? 'many' }
    : known === null
      ? null
      : mapped;
  if (rel && config.missingContext && isModelScoped(rel.model, config)) {
    raise(
      {
        mode: modeFor(config, rel.model),
        model: rel.model,
        operation,
        onViolation: config.onViolation,
      },
      'MISSING_CONTEXT',
      `Missing context for "${config.tenantField}": ${model ?? 'query'}.${field} reaches scoped model "${rel.model}". Wrap execution in withTenant() or withScope().`
    );
  }
  return rel;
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
    throw new BypassAuditError('unsafeBypass() is disabled on this client (allowBypass: false).', {
      operation,
    });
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
        if (scalar !== null && scalar !== undefined) {
          results.push({ field: k, value: scalar, rule });
        }
        continue;
      }

      if (typeof val === 'object') {
        if (
          Array.isArray(val) ||
          k === 'create' ||
          k === 'update' ||
          k === 'upsert' ||
          k === 'data' ||
          k === 'connectOrCreate' ||
          k === 'updateMany'
        ) {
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
        if (scalar !== null && scalar !== undefined) {
          results.push({ field: k, value: scalar });
        }
        continue;
      }

      if (typeof val === 'object') {
        if (
          Array.isArray(val) ||
          k === 'create' ||
          k === 'update' ||
          k === 'upsert' ||
          k === 'data' ||
          k === 'connectOrCreate' ||
          k === 'updateMany'
        ) {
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
  if (where === undefined || where === null) {
    return { spoofed: false };
  }
  if (!isPlainObject(where) && !Array.isArray(where)) {
    return { spoofed: true, attemptedTenantId: where, reason: NOT_A_PLAIN_FILTER };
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

  if (where === undefined || where === null) {
    return predicate;
  }
  if (!isPlainObject(where)) {
    // Dropping the filter here would turn deleteMany({ where }) into "delete everything I own".
    throw new CrossTenantSpoofError(NOT_A_PLAIN_FILTER);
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

  if (where === undefined || where === null) {
    return predicate;
  }
  if (!isPlainObject(where)) {
    // Dropping the filter here would turn deleteMany({ where }) into "delete everything I own".
    throw new CrossTenantSpoofError(NOT_A_PLAIN_FILTER);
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
 * Recursively scopes Prisma relation filters (`is`, `isNot`, `some`, `every`, `none` and the to-one
 * shorthand) inside a `where` tree so related-table predicates cannot act as cross-tenant oracles.
 * Never mutates the caller's `where` object.
 */
export function guardRelationFiltersInWhere(
  where: unknown,
  config: ResolvedScopeConfig,
  activeTenantId: string,
  secondaryTenantId?: string,
  depth = 0,
  model?: string
): unknown {
  if (Array.isArray(where)) {
    return where.map((item) =>
      guardRelationFiltersInWhere(item, config, activeTenantId, secondaryTenantId, depth, model)
    );
  }
  if (!isPlainObject(where)) return where;
  if (depth > config.maxDepth) {
    throw new CrossTenantSpoofError(
      `Query filter nesting exceeded maxDepth (${config.maxDepth}); failing closed.`,
      { model, expectedTenantId: activeTenantId }
    );
  }

  const out = shallowCloneSafe(where);
  for (const key of Object.keys(out)) {
    const val = out[key];
    if (key === 'AND' || key === 'OR' || key === 'NOT') {
      out[key] = guardRelationFiltersInWhere(
        val,
        config,
        activeTenantId,
        secondaryTenantId,
        depth + 1,
        model
      );
      continue;
    }
    if (!isPlainObject(val)) continue;

    const rel = relationOf(config, model, key);
    const verbs = Object.keys(val);
    const onlyVerbs = verbs.length > 0 && verbs.every((v) => RELATION_FILTER_VERBS.has(v));
    if (rel === null || (rel === undefined && !onlyVerbs)) continue;

    const scoped =
      (rel ? isModelScoped(rel.model, config) : true) && modeFor(config, rel?.model) === 'enforce';
    const inner = (sub: unknown): unknown =>
      guardRelationFiltersInWhere(
        sub,
        config,
        activeTenantId,
        secondaryTenantId,
        depth + 1,
        rel?.model
      );
    const wrap = (sub: unknown): unknown =>
      scoped
        ? wrapWhereStrict(
            inner(sub),
            config.tenantField,
            activeTenantId,
            config.secondaryTenantField,
            secondaryTenantId
          )
        : inner(sub);

    if (!onlyVerbs) {
      if (verbs.length > 0) out[key] = wrap(val);
      continue;
    }

    const next: Record<string, unknown> = {};
    for (const verb of verbs) {
      const sub = val[verb];
      // `is: null` and `isNot: null` only test the caller's own foreign key.
      next[verb] = isPlainObject(sub) ? wrap(sub) : sub;
    }
    if (scoped && isPlainObject(val.every)) {
      // "every row of mine matches f" is "none of my rows fails f"; AND-ing the tenant into `every`
      // would instead reveal whether another tenant's rows are attached.
      delete next.every;
      if (Object.keys(val.every).length > 0) {
        const failing = wrap({ NOT: val.every });
        next.none = next.none === undefined ? failing : { OR: [next.none, failing] };
      }
    }
    out[key] = next;
  }
  return out;
}

/**
 * Strips injected nested fields (such as `['customer', 'tenantId']`) from query results
 * without mutating untouched objects.
 */
export function stripInjectedPaths<T>(result: T, paths: readonly (readonly string[])[]): T {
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
 * Recursively walks `args.include` and `args.select`, injecting strict tenant `where` filters into
 * every to-many relation of a scoped model. To-one relations cannot be filtered by Prisma, so their
 * tenant column is selected, recorded in `tracker` and verified after the query.
 */
export function guardNestedRelations(
  args: Record<string, unknown>,
  config: ResolvedScopeConfig,
  activeTenantId: string,
  secondaryTenantId?: string,
  options: NestedRelationOptions = {},
  depth = 0,
  currentPath: readonly string[] = []
): Record<string, unknown> {
  const { model, operation, tracker } = options;
  const out = shallowCloneSafe(args);
  if (out.orderBy !== undefined) guardOrderBy(out.orderBy, config, model, operation);
  if (!isPlainObject(out.include) && !isPlainObject(out.select)) return out;

  if (depth > config.maxDepth) {
    throw new CrossTenantSpoofError(
      `Relation nesting exceeded maxDepth (${config.maxDepth}); failing closed.`,
      { model, operation, expectedTenantId: activeTenantId }
    );
  }

  const predicate = (): Record<string, unknown> =>
    buildTenantPredicate(
      config.tenantField,
      activeTenantId,
      config.secondaryTenantField,
      secondaryTenantId
    );

  const unverifiable = (key: string): void =>
    raise(
      { mode: config.mode, model, operation, onViolation: config.onViolation },
      'CROSS_TENANT_SPOOF',
      `Cannot verify relation "${key}"${model ? ` on "${model}"` : ''}: pass the client via scopePrisma(prisma, config) or declare it in relationMap.`,
      activeTenantId
    );

  const guardToMany = (
    node: Record<string, unknown>,
    target: string,
    path: readonly string[]
  ): Record<string, unknown> => {
    const scoped = isModelScoped(target, config);
    const mode = modeFor(config, target);
    if (scoped) {
      const spoof = inspectWhereForSpoofing(
        node.where,
        config.tenantField,
        activeTenantId,
        config.maxDepth,
        config.secondaryTenantField,
        secondaryTenantId
      );
      if (spoof.spoofed) {
        raise(
          { mode, model: target, operation, onViolation: config.onViolation },
          'CROSS_TENANT_SPOOF',
          spoof.reason ?? 'Cross-tenant spoof in nested relation filter.',
          activeTenantId,
          spoof.attemptedTenantId
        );
      }
    }
    const next = guardNestedRelations(
      node,
      config,
      activeTenantId,
      secondaryTenantId,
      { model: target, operation, tracker },
      depth + 1,
      path
    );
    if (next.where !== undefined) {
      next.where = guardRelationFiltersInWhere(
        next.where,
        config,
        activeTenantId,
        secondaryTenantId,
        depth + 1,
        target
      );
    }
    if (scoped && mode === 'enforce') {
      next.where = wrapWhereStrict(
        next.where,
        config.tenantField,
        activeTenantId,
        config.secondaryTenantField,
        secondaryTenantId
      );
    }
    return next;
  };

  const guardToOne = (
    node: Record<string, unknown>,
    target: string,
    path: readonly string[]
  ): Record<string, unknown> => {
    const verify = isModelScoped(target, config) && modeFor(config, target) === 'enforce';
    if (verify) {
      tracker?.requiredPaths.push([...path]);
      for (const field of Object.keys(predicate())) {
        if (isPlainObject(node.select) && !node.select[field]) {
          node.select = { ...node.select, [field]: true };
          tracker?.injectedFieldPaths.push([...path, field]);
        }
        if (isPlainObject(node.omit) && node.omit[field]) {
          node.omit = { ...node.omit, [field]: false };
          tracker?.injectedFieldPaths.push([...path, field]);
        }
      }
    }
    return guardNestedRelations(
      node,
      config,
      activeTenantId,
      secondaryTenantId,
      { model: target, operation, tracker },
      depth + 1,
      path
    );
  };

  const guardCount = (val: unknown): unknown => {
    let select: Record<string, unknown>;
    if (isPlainObject(val) && isPlainObject(val.select)) {
      select = val.select;
    } else {
      // `_count: true` counts every to-many relation; spell them out so each can be filtered.
      const relations = config.schema?.relations(model);
      if (!relations || [...relations.values()].some((r) => r.kind === undefined)) {
        unverifiable('_count');
        return val;
      }
      select = {};
      for (const [name, r] of relations) if (r.kind === 'many') select[name] = true;
      if (Object.keys(select).length === 0) return val;
    }
    const next: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(select)) {
      const rel = sub ? relationOf(config, model, key, operation) : null;
      if (rel === undefined) unverifiable(`_count.${key}`);
      if (!rel) {
        next[key] = sub;
        continue;
      }
      const node = guardToMany(
        isPlainObject(sub) ? shallowCloneSafe(sub) : {},
        rel.model,
        currentPath
      );
      next[key] = node.where === undefined ? true : node;
    }
    return { select: next };
  };

  const processSelectionMap = (
    selection: Record<string, unknown>,
    isInclude: boolean
  ): Record<string, unknown> => {
    const nextMap: Record<string, unknown> = {};
    for (const key of Object.keys(selection)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      const val = selection[key];
      if (!val) {
        nextMap[key] = val;
        continue;
      }
      if (key === '_count') {
        nextMap[key] = guardCount(val);
        continue;
      }
      const rel = relationOf(config, model, key, operation);
      if (!rel) {
        // Only relations can appear in `include` or carry nested arguments.
        if (rel === undefined && (isInclude || isPlainObject(val))) unverifiable(key);
        nextMap[key] = val;
        continue;
      }
      const node = isPlainObject(val) ? shallowCloneSafe(val) : {};
      const path = [...currentPath, key];
      const next =
        rel.kind === 'one' ? guardToOne(node, rel.model, path) : guardToMany(node, rel.model, path);
      nextMap[key] = Object.keys(next).length === 0 ? val : next;
    }
    return nextMap;
  };

  if (isPlainObject(out.include)) out.include = processSelectionMap(out.include, true);
  if (isPlainObject(out.select)) out.select = processSelectionMap(out.select, false);
  return out;
}

/** Ordering shared rows by a scoped relation would rank them by every tenant's data. */
function guardOrderBy(
  orderBy: unknown,
  config: ResolvedScopeConfig,
  model: string | undefined,
  operation: string | undefined
): void {
  if (!model || isModelScoped(model, config)) return;
  for (const entry of Array.isArray(orderBy) ? orderBy : [orderBy]) {
    if (!isPlainObject(entry)) continue;
    for (const [key, val] of Object.entries(entry)) {
      const rel = relationOf(config, model, key, operation);
      if (!rel || !isPlainObject(val)) continue;
      if (isModelScoped(rel.model, config)) {
        raise(
          { mode: modeFor(config, rel.model), model, operation, onViolation: config.onViolation },
          'CROSS_TENANT_SPOOF',
          `Ordering unscoped "${model}" by scoped relation "${key}" would reveal other tenants' data.`
        );
      }
      guardOrderBy(val, config, rel.model, operation);
    }
  }
}

function extractAssignedTenantValue(raw: unknown): {
  readonly present: boolean;
  readonly value: unknown;
} {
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
  if (extracted.value === expected) return false;
  raise(
    {
      mode: options?.mode ?? 'enforce',
      model: options?.model,
      operation: options?.operation,
      onViolation: options?.onViolation,
    },
    'CROSS_TENANT_SPOOF',
    `Write tenant spoof detected: payload sets ${field}="${String(extracted.value)}", active is "${expected}".`,
    expected,
    extracted.value
  );
  return true;
}

/** Guards the verbs (`create`, `connect`, `updateMany`, ...) of one nested relation write. */
function guardNestedWriteOperation(
  relWrite: Record<string, unknown>,
  tenantField: string,
  activeTenantId: string,
  options: GuardWriteOptions,
  depth: number,
  rel?: ResolvedRelationTarget
): Record<string, unknown> {
  const maxDepth = options.maxDepth ?? 12;
  const { config, model, secondaryTenantField, secondaryTenantId } = options;
  const mode =
    config && model
      ? modeFor({ ...config, mode: options.mode ?? config.mode }, model)
      : (options.mode ?? 'enforce');
  const scoped = rel && config ? isModelScoped(rel.model, config) : true;
  const enforced = scoped && mode === 'enforce';
  const fail = (message: string, attempted?: unknown): void =>
    raise(
      { mode, model, operation: options.operation, onViolation: options.onViolation },
      'CROSS_TENANT_SPOOF',
      message,
      activeTenantId,
      attempted
    );

  if (depth > maxDepth) {
    fail(`Nested write exceeded maxDepth (${maxDepth}); failing closed.`);
    return relWrite;
  }

  const childOptions: GuardWriteOptions = { ...options, mode };
  const each = (value: unknown, fn: (item: unknown) => unknown): unknown =>
    Array.isArray(value) ? value.map(fn) : fn(value);

  const createData = (data: unknown): unknown =>
    scoped
      ? guardWriteData(data, tenantField, activeTenantId, childOptions, depth + 1)
      : guardNestedRelationWritesOnly(data, tenantField, activeTenantId, childOptions, depth + 1);
  const updateData = (data: unknown): unknown =>
    scoped
      ? guardMutationData(data, tenantField, activeTenantId, childOptions, depth + 1)
      : guardNestedRelationWritesOnly(data, tenantField, activeTenantId, childOptions, depth + 1);

  const guardWhere = (where: unknown, unique: boolean): unknown => {
    if (scoped) {
      const spoof = inspectWhereForSpoofing(
        where,
        tenantField,
        activeTenantId,
        maxDepth,
        secondaryTenantField,
        secondaryTenantId
      );
      if (spoof.spoofed) {
        fail(
          spoof.reason ?? 'Cross-tenant spoof in nested write where clause.',
          spoof.attemptedTenantId
        );
      }
    }
    const inner = config
      ? guardRelationFiltersInWhere(where, config, activeTenantId, secondaryTenantId, 0, model)
      : where;
    if (!enforced) return inner;
    const wrap = unique ? wrapWhereUniqueStrict : wrapWhereStrict;
    return wrap(inner, tenantField, activeTenantId, secondaryTenantField, secondaryTenantId);
  };
  const uniqueWhere = (item: unknown): unknown =>
    isPlainObject(item) ? guardWhere(item, true) : item;

  const out = shallowCloneSafe(relWrite);
  const toOne = rel?.kind === 'one';
  if (enforced && !toOne && options.lookups && depth > 1 && out.set !== undefined) {
    fail(
      `Nested \`set\` on "${model}" could detach another tenant's rows; use it on the parent model directly, or connect and disconnect.`
    );
  }

  if (out.create !== undefined) out.create = createData(out.create);
  if (isPlainObject(out.createMany)) {
    out.createMany = { ...shallowCloneSafe(out.createMany), data: createData(out.createMany.data) };
  }
  if (out.connect !== undefined) out.connect = each(out.connect, uniqueWhere);
  if (out.set !== undefined) out.set = each(out.set, uniqueWhere);
  if (out.connectOrCreate !== undefined) {
    out.connectOrCreate = each(out.connectOrCreate, (item) =>
      isPlainObject(item)
        ? { ...item, where: uniqueWhere(item.where), create: createData(item.create) }
        : item
    );
  }

  for (const verb of ['delete', 'disconnect'] as const) {
    const value = out[verb];
    if (value === undefined || value === false) continue;
    if (toOne) {
      if (enforced) out[verb] = guardWhere(value === true ? undefined : value, false);
    } else {
      out[verb] = each(value, uniqueWhere);
    }
  }

  if (out.update !== undefined) {
    out.update = each(out.update, (item) => {
      if (!isPlainObject(item)) return item;
      const keys = Object.keys(item);
      const wrapped = keys.length > 0 && keys.every((k) => k === 'where' || k === 'data');
      if (!toOne) {
        return wrapped
          ? { ...item, where: uniqueWhere(item.where), data: updateData(item.data) }
          : updateData(item);
      }
      const data = updateData(wrapped ? item.data : item);
      const where = wrapped ? item.where : undefined;
      return enforced || where !== undefined ? { where: guardWhere(where, false), data } : data;
    });
  }
  if (out.updateMany !== undefined) {
    out.updateMany = each(out.updateMany, (item) =>
      isPlainObject(item)
        ? {
            ...item,
            ...(enforced || item.where !== undefined
              ? { where: guardWhere(item.where, false) }
              : {}),
            data: updateData(item.data),
          }
        : item
    );
  }
  if (out.deleteMany !== undefined) {
    out.deleteMany = each(out.deleteMany, (item) =>
      isPlainObject(item) ? guardWhere(item, false) : item
    );
  }
  if (out.upsert !== undefined) {
    const lookedUp =
      options.lookups && depth === 1 && isPlainObject(out.upsert) && out.upsert.where === undefined;
    if (toOne && scoped && !lookedUp) {
      // Prisma cannot filter a to-one upsert by tenant (its engine fails on `where` here).
      fail(
        `Nested to-one upsert on scoped model "${model}" cannot be tenant-filtered here; run it on the parent model directly, without \`where\`.`
      );
    }
    out.upsert = each(out.upsert, (item) =>
      isPlainObject(item)
        ? {
            ...item,
            ...(item.where !== undefined ? { where: uniqueWhere(item.where) } : {}),
            create: createData(item.create),
            update: updateData(item.update),
          }
        : item
    );
  }
  return out;
}

function hasNestedWriteVerb(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).some((k) => NESTED_WRITE_VERBS.has(k));
}

/** The relation field whose foreign key is `field` on `model` (e.g. `tenant` for `tenantId`). */
function backingRelation(
  config: ResolvedScopeConfig,
  model: string | undefined,
  field: string
):
  | { readonly name: string; readonly rel: SchemaRelation; readonly targetField: string }
  | undefined {
  const relations = config.schema?.relations(model);
  if (!relations) return undefined;
  for (const [name, rel] of relations) {
    const idx = rel.fromFields?.indexOf(field) ?? -1;
    if (idx >= 0 && rel.fromFields!.length === 1) {
      return { name, rel, targetField: rel.toFields?.[idx] ?? 'id' };
    }
  }
  const name = config.tenantRelation || field.replace(/_?id$/i, '');
  const rel = config.tenantRelation === false ? undefined : relations.get(name);
  return rel && rel.fromFields === undefined ? { name, rel, targetField: 'id' } : undefined;
}

/**
 * Guards every relation write in a (already cloned) row, including writes that would move the row to
 * another tenant through the relation behind `tenantField` instead of the scalar column.
 */
function processNestedRelationWrites(
  row: Record<string, unknown>,
  tenantField: string,
  activeTenantId: string,
  options: GuardWriteOptions | undefined,
  depth: number
): Record<string, unknown> {
  if (options?.flat) return row;
  const config = options?.config;
  const model = options?.model;
  const rowScoped = config !== undefined && model !== undefined && isModelScoped(model, config);
  const owners = rowScoped
    ? (
        [
          [tenantField, activeTenantId],
          [options?.secondaryTenantField, options?.secondaryTenantId],
        ] as const
      ).flatMap(([field, id]) => {
        const backing = field && id ? backingRelation(config, model, field) : undefined;
        return backing ? [{ ...backing, field: field!, id: id! }] : [];
      })
    : [];
  const fail = (message: string): void =>
    raise(
      {
        mode: options?.mode ?? 'enforce',
        model,
        operation: options?.operation,
        onViolation: options?.onViolation,
      },
      'CROSS_TENANT_SPOOF',
      message,
      activeTenantId
    );

  let writesOwnFk = false;
  for (const key of Object.keys(row)) {
    if (key === tenantField || key === options?.secondaryTenantField) continue;
    const val = row[key];
    if (!isPlainObject(val)) continue;

    const rel = config
      ? relationOf(config, model, key, options?.operation)
      : options?.relationMap?.[key];
    // Unknown keys are guarded as relations when they carry nested write verbs.
    if (rel === null || (rel === undefined && !hasNestedWriteVerb(val))) continue;

    const known = config?.schema?.relation(model, key) ?? undefined;
    if (known?.fromFields?.length) writesOwnFk = true;

    const owner = owners.find((o) => o.name === key);
    if (owner) {
      const target = isPlainObject(val.connect) ? val.connect : undefined;
      const allowed =
        target !== undefined &&
        Object.keys(val).length === 1 &&
        Object.keys(target).length === 1 &&
        target[owner.targetField] === owner.id;
      if (!allowed) {
        fail(
          `Relation "${key}" decides the tenant of "${model}"; it may only connect the active tenant.`
        );
      }
      continue;
    }
    if (
      rel &&
      known &&
      known.fromFields === undefined &&
      rowScoped &&
      !isModelScoped(rel.model, config)
    ) {
      if (config.tenantRelation === undefined && owners.length === 0) {
        fail(
          `Cannot tell whether relation "${key}" decides the tenant of "${model}": this Prisma client hides foreign keys. Set tenantRelation in the scopemw config (false if there is none).`
        );
      }
    }
    if (rel && known && config && !rowScoped && isModelScoped(rel.model, config)) {
      const back = backingRelation(config, rel.model, tenantField);
      if (
        back &&
        back.rel.relationName === known.relationName &&
        back.rel.model === model?.toLowerCase()
      ) {
        if (
          ['create', 'createMany', 'connect', 'connectOrCreate', 'set', 'upsert'].some(
            (v) => v in val
          )
        ) {
          fail(
            `Relation "${key}" would assign "${rel.model}" rows to a tenant; write them directly instead.`
          );
        }
      }
    }

    row[key] = guardNestedWriteOperation(
      val,
      tenantField,
      activeTenantId,
      { ...options, model: rel?.model ?? (config?.schema ? undefined : model) },
      depth + 1,
      rel
    );
  }

  // Prisma rejects scalar foreign keys next to relation writes, so stamp through the relation.
  if (writesOwnFk || owners.some((o) => o.name in row)) {
    for (const o of owners) {
      if ((o.rel.fromFields !== undefined || config?.tenantRelation) && row[o.field] === o.id) {
        delete row[o.field];
        row[o.name] = { connect: { [o.targetField]: o.id } };
      }
    }
  }
  return row;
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

  const processRow = (input: unknown): unknown => {
    const row = toPlainRow(input);
    if (!row) return input;
    if (!checkFieldReassignment(row, tenantField, activeTenantId, options)) {
      row[tenantField] = activeTenantId;
    }
    if (
      secondaryField &&
      secondaryId &&
      !checkFieldReassignment(row, secondaryField, secondaryId, options)
    ) {
      row[secondaryField] = secondaryId;
    }
    return processNestedRelationWrites(row, tenantField, activeTenantId, options, depth);
  };

  return Array.isArray(data) ? data.map(processRow) : processRow(data);
}

/** Guards nested relation writes under a model that is not itself tenant-scoped. */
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
  const row = toPlainRow(data);
  if (!row) return data;
  return processNestedRelationWrites(row, tenantField, activeTenantId, options, depth);
}

/**
 * Validates `data` payloads for `update` / `updateMany` / `upsert.update`.
 * Blocks reassignment of `tenantField` or `secondaryTenantField` (including `{ set }` wrappers)
 * and guards nested relation writes without stamping unrelated update fields.
 */
export function guardMutationData(
  data: unknown,
  tenantField: string,
  activeTenantId: string,
  options?: GuardWriteOptions,
  depth = 0
): unknown {
  const row = toPlainRow(data);
  if (!row) return data;
  checkFieldReassignment(row, tenantField, activeTenantId, options);
  if (options?.secondaryTenantField && options.secondaryTenantId) {
    checkFieldReassignment(row, options.secondaryTenantField, options.secondaryTenantId, options);
  }
  return processNestedRelationWrites(row, tenantField, activeTenantId, options, depth);
}

/** Every `cursor` in the query with the model it addresses; `node` is the object that holds it. */
export interface SchemaForeignKey {
  readonly model: string;
  readonly field: string;
  /** Target column to value, or undefined when the written value cannot be checked. */
  readonly target?: Readonly<Record<string, unknown>>;
}

/** Raw foreign-key columns in a write payload that point at scoped models, found through the schema. */
export function collectSchemaForeignKeys(
  data: unknown,
  rootModel: string | undefined,
  config: ResolvedScopeConfig
): SchemaForeignKey[] {
  const found: SchemaForeignKey[] = [];
  const walk = (node: unknown, model: string | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, model);
      return;
    }
    const relations = config.schema?.relations(model);
    if (!relations || !isPlainObject(node)) return;
    for (const [name, rel] of relations) {
      const from = rel.fromFields ?? [];
      // A key that includes the tenant column is already enforced by the database.
      const tenantBound =
        from.includes(config.tenantField) || from.some((f) => f in config.foreignKeyMap);
      if (from.length > 0 && !tenantBound && isModelScoped(rel.model, config)) {
        const values = from.map((f) => {
          const v = node[f];
          return isPlainObject(v) && 'set' in v ? v.set : v;
        });
        if (values.some((v) => v !== undefined) && !values.includes(null)) {
          // Partial composite keys and atomic operators such as `{ increment }` leave the target unknown.
          const known = values.every((v) => v !== undefined && !isPlainObject(v));
          found.push({
            model: rel.model,
            field: from.join(', '),
            ...(known
              ? {
                  target: Object.fromEntries(
                    from.map((_, i) => [rel.toFields?.[i] ?? 'id', values[i]])
                  ),
                }
              : {}),
          });
        }
      }

      const write = node[name];
      if (!isPlainObject(write)) continue;
      walk(write.create, rel.model);
      if (isPlainObject(write.createMany)) walk(write.createMany.data, rel.model);
      for (const verb of ['connectOrCreate', 'update', 'updateMany', 'upsert'] as const) {
        const items = Array.isArray(write[verb]) ? write[verb] : [write[verb]];
        for (const item of items) {
          if (!isPlainObject(item)) continue;
          if (verb === 'update' && !isPlainObject(item.data)) walk(item, rel.model);
          walk(item.data, rel.model);
          walk(item.create, rel.model);
          walk(item.update, rel.model);
        }
      }
    }
  };
  walk(data, rootModel);
  return found;
}

/**
 * Relations of a root update whose current rows decide whether the write is safe: `set` detaches rows
 * that are not listed, and a to-one `upsert` updates whatever is attached. Prisma can filter neither.
 */
export function relationsToLookUp(
  data: unknown,
  model: string | undefined,
  config: ResolvedScopeConfig
): Array<{ readonly name: string; readonly model: string; readonly many: boolean }> {
  if (!isPlainObject(data)) return [];
  return Object.entries(data).flatMap(([name, write]) => {
    if (!isPlainObject(write) || (write.set === undefined && write.upsert === undefined)) return [];
    const rel = relationOf(config, model, name);
    if (!rel || !isModelScoped(rel.model, config)) return [];
    const many = rel.kind !== 'one';
    return many === (write.set !== undefined) ? [{ name, model: rel.model, many }] : [];
  });
}

export function collectCursors(
  args: Record<string, unknown>,
  config: ResolvedScopeConfig,
  model: string | undefined
): Array<{ readonly model: string; readonly node: Record<string, unknown> }> {
  const found: Array<{ model: string; node: Record<string, unknown> }> = [];
  const walk = (node: Record<string, unknown>, current: string | undefined): void => {
    if (isPlainObject(node.cursor) && current && isModelScoped(current, config)) {
      found.push({ model: current, node });
    }
    for (const selection of [node.include, node.select]) {
      if (!isPlainObject(selection)) continue;
      for (const [key, val] of Object.entries(selection)) {
        const rel = isPlainObject(val) ? relationOf(config, current, key) : null;
        if (rel) walk(val as Record<string, unknown>, rel.model);
      }
    }
  };
  walk(args, model);
  return found;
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
      if (requireField && isRootRecord) {
        fail('Ownership verification failed closed: result is not a record with a tenant field.');
      }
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

/**
 * Validates the `set_config` name/value pairs for an RLS transaction. A configured secondary
 * setting without a value is an error: the policy would otherwise run with a stale or empty one.
 */
export function resolveRlsSettings(
  options: { readonly settingName?: string; readonly secondarySettingName?: string },
  tenantId: string,
  secondaryTenantId: string | undefined
): Array<readonly [name: string, value: string]> {
  const settings: Array<readonly [string, string]> = [
    [options.settingName ?? 'app.current_tenant_id', tenantId],
  ];
  if (options.secondarySettingName !== undefined) {
    if (!secondaryTenantId) {
      throw new MissingScopeContextError(
        `RLS setting "${options.secondarySettingName}" needs secondaryTenantId; pass it via withScope().`
      );
    }
    settings.push([options.secondarySettingName, secondaryTenantId]);
  }
  for (const [name] of settings) {
    if (typeof name !== 'string' || !PG_SETTING_NAME_RE.test(name)) {
      throw new Error(`Invalid PostgreSQL RLS setting name: "${name}". Expected "namespace.name".`);
    }
  }
  return settings;
}
