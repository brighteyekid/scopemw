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

export {
  getScopeContext,
  requireTenantId,
  unsafeBypass,
  unsafeSwitchTenant,
  withScope,
  withTenant,
};
import {
  CrossTenantSpoofError,
  MissingScopeContextError,
  PolicyDeniedError,
  RawQueryBlockedError,
} from '../errors.js';
import {
  assertBypassAllowed,
  assertOwnership,
  buildTenantPredicate,
  collectCursors,
  collectForeignKeyRefs,
  collectSchemaForeignKeys,
  findUndeclaredScalarFkFields,
  guardMutationData,
  guardNestedRelations,
  guardNestedRelationWritesOnly,
  guardRelationFiltersInWhere,
  guardWriteData,
  inspectWhereForSpoofing,
  isActorScoped,
  isModelScoped,
  isPlainObject,
  materialize,
  relationsToLookUp,
  resolveEffectiveMode,
  resolveRlsSettings,
  resolveScopeConfig,
  stripInjectedPaths,
  wrapWhereStrict,
  wrapWhereUniqueStrict,
  type NestedToOneTracker,
  type SchemaForeignKey,
} from '../guard.js';
import { readPrismaSchema } from '../schema.js';
import type {
  BypassMeta,
  PrismaLikeClient,
  PrismaQueryHookParams,
  ResolvedForeignKeyRule,
  ResolvedScopeConfig,
  ScopeConfig,
  ViolationEvent,
} from '../types.js';

const READ_OPERATIONS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);
const LOOKUP_OPERATIONS = new Set(['findUnique', 'findUniqueOrThrow']);
const CREATE_OPERATIONS = new Set(['create', 'createMany', 'createManyAndReturn']);
const UNIQUE_MUTATIONS = new Set(['update', 'delete', 'upsert']);
const MANY_MUTATIONS = new Set(['updateMany', 'updateManyAndReturn', 'deleteMany']);

const RAW_OPERATIONS = new Set([
  '$queryRaw',
  '$queryRawUnsafe',
  '$queryRawTyped',
  '$executeRaw',
  '$executeRawUnsafe',
  '$runCommandRaw',
  'findRaw',
  'aggregateRaw',
]);

function lowerFirst(str: string): string {
  return str.length > 0 ? str.charAt(0).toLowerCase() + str.slice(1) : str;
}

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

function createTracker(): NestedToOneTracker {
  return { requiredPaths: [], injectedFieldPaths: [] };
}

type Delegate = Record<string, (args: Record<string, unknown>) => Promise<unknown>>;

interface ScopePass {
  readonly config: ResolvedScopeConfig;
  readonly id: string;
  readonly secondaryId: string | undefined;
  /** Whether the operation's own model is scoped by this pass, or only its relations. */
  readonly root: boolean;
}

function findDelegate(client: PrismaLikeClient | undefined, model: string): Delegate | undefined {
  if (!client) return undefined;
  const lower = model.toLowerCase();
  const key =
    [lowerFirst(model), model].find((k) => k in client) ??
    Object.keys(client).find((k) => k.toLowerCase() === lower);
  return key ? (client[key] as Delegate | undefined) : undefined;
}

/**
 * Verification queries must see the caller's uncommitted rows and RLS settings, so inside an
 * interactive transaction they run on that transaction rather than on the base client.
 */
function clientForQuery(
  client: PrismaLikeClient | undefined,
  params: PrismaQueryHookParams
): PrismaLikeClient | undefined {
  const tx = params.__internalParams?.transaction;
  const create = client?._createItxClient;
  return tx?.kind === 'itx' && typeof create === 'function'
    ? (create.call(client, tx) as PrismaLikeClient)
    : client;
}

/**
 * Creates a Prisma 5/6/7 `$extends` query extension enforcing multi-tenant isolation.
 * Prefer `scopePrisma(prisma, config)`: without the 2nd `client` argument the schema is unknown, so
 * every relation must be declared in `relationMap` and `cursor` and foreign-key checks fail closed.
 */
export function createPrismaScopeExtension(
  config: ScopeConfig = {},
  client?: PrismaLikeClient
): Record<string, unknown> {
  if (config.postgresRls) {
    throw new Error(
      'scopemw: `postgresRls` is not supported inside per-query `$extends` hooks because batch transactions cannot guarantee same-connection execution. Use `withPrismaRls(prisma, async (tx) => ...)` for transaction-safe PostgreSQL RLS.'
    );
  }

  const resolved = resolveScopeConfig(config, readPrismaSchema(client));
  const hasModeOverrides =
    Object.keys(resolved.modelModes).length > 0 || Boolean(resolved.enforceOperations?.size);
  const hasForeignKeys =
    Object.keys(resolved.foreignKeyMap).length > 0 || resolved.strictForeignKeys;
  const notifiedBypasses = new WeakSet<BypassMeta>();

  const notifyBypassOnce = (meta: BypassMeta): void => {
    if (!resolved.onBypass || notifiedBypasses.has(meta)) return;
    notifiedBypasses.add(meta);
    resolved.onBypass(meta);
  };

  const handleRawOperation = async ({ model, operation, args, query }: PrismaQueryHookParams) => {
    // Prisma also routes model operations here after the $allModels hook has guarded them.
    if (model && !RAW_OPERATIONS.has(operation)) {
      return query(args);
    }
    if (isInternalRlsBypass()) {
      return query(args);
    }

    const ctx = getScopeContext();
    if (ctx?.bypass) {
      assertBypassAllowed(ctx.bypass, resolved, operation);
      notifyBypassOnce(ctx.bypass);
      return query(args);
    }

    if (resolved.blockRawQueries) {
      const rawMode = resolveEffectiveMode(undefined, resolved, operation);
      const rawConfig = rawMode === resolved.mode ? resolved : { ...resolved, mode: rawMode };
      const event = emitViolation(rawConfig, {
        code: 'RAW_QUERY_BLOCKED',
        operation,
        expectedTenantId: ctx?.tenantId,
        message: `Raw query "${operation}" is blocked on a tenant-scoped Prisma client.`,
      });
      if (rawConfig.mode === 'enforce') {
        throw new RawQueryBlockedError(operation, event.message, {
          expectedTenantId: ctx?.tenantId,
        });
      }
    }

    return query(args);
  };

  const runPolicyCheck = async (
    opConfig: ResolvedScopeConfig,
    ctx: NonNullable<ReturnType<typeof getScopeContext>>,
    model: string | undefined,
    operation: string,
    safeArgs: Record<string, unknown>
  ): Promise<void> => {
    const allowed = await opConfig.authorize!({ ctx, model, operation, args: safeArgs });
    if (!allowed) {
      const event = emitViolation(opConfig, {
        code: 'POLICY_DENIED',
        model,
        operation,
        expectedTenantId: ctx.tenantId,
        message: `Access denied by authorize policy for ${model ?? 'unknown'}.${operation}().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new PolicyDeniedError(event.message, {
          model,
          operation,
          expectedTenantId: ctx.tenantId,
        });
      }
    }
  };

  const runForeignKeyCheck = async (
    opConfig: ResolvedScopeConfig,
    ctx: NonNullable<ReturnType<typeof getScopeContext>>,
    model: string | undefined,
    operation: string,
    payload: unknown,
    tenantId: string,
    secondaryId: string | undefined,
    verifyClient: PrismaLikeClient | undefined,
    detected: readonly SchemaForeignKey[]
  ): Promise<void> => {
    if (opConfig.strictForeignKeys) {
      const undeclared = findUndeclaredScalarFkFields(payload, opConfig, opConfig.maxDepth).filter(
        (u) =>
          !detected.some(
            (d) => d.field === u.field && d.target && Object.values(d.target)[0] === u.value
          )
      );
      for (let i = 0; i < undeclared.length; i++) {
        const u = undeclared[i]!;
        const event = emitViolation(opConfig, {
          code: 'CROSS_TENANT_SPOOF',
          model,
          operation,
          expectedTenantId: tenantId,
          attemptedTenantId: u.value,
          message: `Undeclared raw scalar foreign key "${u.field}" is blocked under strictForeignKeys; declare it in foreignKeyMap or allowedScalarIdFields.`,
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

    const verifyGroups = new Map<
      string,
      { rule: ResolvedForeignKeyRule; field: string; ids: Set<unknown> }
    >();

    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i]!;
      const fkMode = ref.rule.mode ?? 'verify';
      if (fkMode === 'reject') {
        const event = emitViolation(opConfig, {
          code: 'CROSS_TENANT_SPOOF',
          model,
          operation,
          expectedTenantId: tenantId,
          attemptedTenantId: ref.value,
          message: `Raw scalar foreign key "${ref.field}" is blocked; use nested relation connect or mode: "verify".`,
        });
        if (opConfig.mode === 'enforce') {
          throw new CrossTenantSpoofError(event.message, {
            model,
            operation,
            expectedTenantId: tenantId,
            attemptedTenantId: ref.value,
          });
        }
        continue;
      }
      const key = `${ref.rule.model}\0${ref.rule.targetField}`;
      let group = verifyGroups.get(key);
      if (!group) {
        group = { rule: ref.rule, field: ref.field, ids: new Set() };
        verifyGroups.set(key, group);
      }
      group.ids.add(ref.value);
    }

    for (const group of verifyGroups.values()) {
      const targetModel = group.rule.model;
      const targetField = group.rule.targetField;
      const delegate = findDelegate(verifyClient, targetModel);

      if (
        !delegate ||
        (typeof delegate.count !== 'function' && typeof delegate.findMany !== 'function')
      ) {
        const event = emitViolation(opConfig, {
          code: 'MISSING_CONTEXT',
          model,
          operation,
          expectedTenantId: tenantId,
          message: `Cannot verify foreign key "${group.field}" against model "${targetModel}": pass Prisma client via scopePrisma(prisma, config) or set mode: "reject".`,
        });
        if (opConfig.mode === 'enforce') {
          throw new MissingScopeContextError(event.message, { model, operation });
        }
        continue;
      }

      const uniqueIds = Array.from(group.ids);
      const where: Record<string, unknown> = {
        ...buildTenantPredicate(
          opConfig.tenantField,
          tenantId,
          opConfig.secondaryTenantField,
          secondaryId
        ),
        [targetField]: { in: uniqueIds },
      };
      if (isActorScoped(targetModel, opConfig, ctx) && opConfig.actorField && ctx.actorId) {
        where[opConfig.actorField] = ctx.actorId;
      }

      let ownedCount: number;
      if (targetField === 'id' && typeof delegate.count === 'function') {
        ownedCount = Number(await delegate.count({ where }));
      } else if (typeof delegate.findMany === 'function') {
        const rows = await delegate.findMany({ where, select: { [targetField]: true } });
        const matched = new Set<unknown>();
        if (Array.isArray(rows)) {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i] as Record<string, unknown> | undefined;
            if (row && targetField in row) matched.add(row[targetField]);
          }
        }
        ownedCount = matched.size;
      } else {
        ownedCount = Number(await delegate.count!({ where }));
      }

      if (ownedCount !== uniqueIds.length) {
        const event = emitViolation(opConfig, {
          code: 'CROSS_TENANT_SPOOF',
          model,
          operation,
          expectedTenantId: tenantId,
          attemptedTenantId: uniqueIds.length === 1 ? uniqueIds[0] : uniqueIds,
          message: `Foreign key "${group.field}" references a "${targetModel}" record outside tenant "${tenantId}".`,
        });
        if (opConfig.mode === 'enforce') {
          throw new CrossTenantSpoofError(event.message, {
            model,
            operation,
            expectedTenantId: tenantId,
            attemptedTenantId: uniqueIds.length === 1 ? uniqueIds[0] : uniqueIds,
          });
        }
      }
    }
  };

  const blockWrite = (
    cfg: ResolvedScopeConfig,
    model: string | undefined,
    operation: string,
    expectedTenantId: string,
    message: string
  ): void => {
    const event = emitViolation(cfg, {
      code: 'CROSS_TENANT_SPOOF',
      model,
      operation,
      expectedTenantId,
      message,
    });
    if (cfg.mode === 'enforce') {
      throw new CrossTenantSpoofError(event.message, { model, operation, expectedTenantId });
    }
  };

  const ownedBy = (
    row: Record<string, unknown>,
    target: string,
    passes: readonly ScopePass[]
  ): boolean =>
    passes.every(
      (p) =>
        !isModelScoped(target, p.config) ||
        Object.entries(
          buildTenantPredicate(
            p.config.tenantField,
            p.id,
            p.config.secondaryTenantField,
            p.secondaryId
          )
        ).every(([field, id]) => row[field] === id)
    );

  const ownerSelect = (target: string, passes: readonly ScopePass[]): Record<string, true> => {
    const select: Record<string, true> = {};
    for (const { config: cfg, secondaryId } of passes) {
      if (!isModelScoped(target, cfg)) continue;
      select[cfg.tenantField] = true;
      if (cfg.secondaryTenantField && secondaryId) select[cfg.secondaryTenantField] = true;
    }
    return select;
  };

  /** Raw foreign keys must point at rows of the active scope: one query per referenced model. */
  const verifySchemaForeignKeys = async (
    refs: readonly SchemaForeignKey[],
    passes: readonly ScopePass[],
    model: string | undefined,
    operation: string,
    verifyClient: PrismaLikeClient | undefined,
    inBatch: boolean
  ): Promise<void> => {
    const { config: cfg, id } = passes[0]!;
    const groups = new Map<string, SchemaForeignKey[]>();
    for (const ref of refs) {
      if (!ref.target) {
        blockWrite(
          cfg,
          model,
          operation,
          id,
          `Foreign key "${ref.field}" is written in a form that cannot be verified; set all its columns to plain values.`
        );
        continue;
      }
      const key = `${ref.model}\0${Object.keys(ref.target).join()}`;
      const group = groups.get(key);
      if (group) group.push(ref);
      else groups.set(key, [ref]);
    }
    for (const group of groups.values()) {
      const target = group[0]!.model;
      const fields = Object.keys(group[0]!.target!);
      const delegate = findDelegate(verifyClient, target);
      if (typeof delegate?.findMany !== 'function') {
        blockWrite(
          cfg,
          model,
          operation,
          id,
          `Cannot verify foreign key "${group[0]!.field}": model "${target}" is not available on the client.`
        );
        continue;
      }
      const where =
        fields.length === 1
          ? { [fields[0]!]: { in: [...new Set(group.map((r) => r.target![fields[0]!]))] } }
          : { OR: group.map((r) => r.target) };
      const select = {
        ...ownerSelect(target, passes),
        ...Object.fromEntries(fields.map((f) => [f, true])),
      };
      const rows = (await delegate.findMany({ where, select })) as Array<Record<string, unknown>>;
      const keyOf = (row: Readonly<Record<string, unknown>>): string =>
        fields.map((f) => String(row[f])).join('\0');
      const owned = new Map(rows.map((row) => [keyOf(row), ownedBy(row, target, passes)]));
      for (const ref of group) {
        // Rows created earlier in the same batch are not visible yet; the database checks those keys.
        if (owned.get(keyOf(ref.target!)) ?? inBatch) continue;
        blockWrite(
          cfg,
          model,
          operation,
          id,
          `Foreign key "${ref.field}" references a "${target}" record outside tenant "${id}".`
        );
      }
    }
  };

  const verifyReplacedRows = async (
    data: unknown,
    where: unknown,
    passes: readonly ScopePass[],
    model: string | undefined,
    operation: string,
    verifyClient: PrismaLikeClient | undefined
  ): Promise<void> => {
    const { config: cfg, id } = passes[0]!;
    const relations = relationsToLookUp(data, model, cfg);
    if (relations.length === 0) return;
    const delegate = model ? findDelegate(verifyClient, model) : undefined;
    if (typeof delegate?.findUnique !== 'function') {
      blockWrite(
        cfg,
        model,
        operation,
        id,
        `Cannot check the rows behind "${relations[0]!.name}": pass the client via scopePrisma(prisma, config).`
      );
      return;
    }
    const select = Object.fromEntries(
      relations.map((rel) => {
        const owner = ownerSelect(rel.model, passes);
        const foreign = passes
          .filter((p) => isModelScoped(rel.model, p.config))
          .map((p) => ({
            NOT: buildTenantPredicate(
              p.config.tenantField,
              p.id,
              p.config.secondaryTenantField,
              p.secondaryId
            ),
          }));
        return [
          rel.name,
          rel.many ? { where: { OR: foreign }, select: owner, take: 1 } : { select: owner },
        ];
      })
    );
    const row = (await delegate.findUnique({
      where: where as Record<string, unknown>,
      select,
    })) as Record<string, unknown> | null;
    for (const rel of relations) {
      const current = row?.[rel.name];
      const attached = (Array.isArray(current) ? current : [current]) as Array<
        Record<string, unknown> | null | undefined
      >;
      if (attached.every((r) => !r || ownedBy(r, rel.model, passes))) continue;
      blockWrite(
        cfg,
        model,
        operation,
        id,
        `Relation "${rel.name}" holds a "${rel.model}" record outside tenant "${id}" that this write would change.`
      );
    }
  };

  const checkWhereSpoof = (
    pass: ScopePass,
    model: string | undefined,
    operation: string,
    where: unknown
  ): void => {
    const { config: cfg, id, secondaryId } = pass;
    const spoof = inspectWhereForSpoofing(
      where,
      cfg.tenantField,
      id,
      cfg.maxDepth,
      cfg.secondaryTenantField,
      secondaryId
    );
    if (!spoof.spoofed) return;
    const event = emitViolation(cfg, {
      code: 'CROSS_TENANT_SPOOF',
      model,
      operation,
      expectedTenantId: id,
      attemptedTenantId: spoof.attemptedTenantId,
      message: spoof.reason ?? `Cross-tenant spoof in ${model}.${operation}().`,
    });
    if (cfg.mode === 'enforce') {
      throw new CrossTenantSpoofError(event.message, {
        model,
        operation,
        expectedTenantId: id,
        attemptedTenantId: spoof.attemptedTenantId,
      });
    }
  };

  const scopeWhere = (pass: ScopePass, operation: string, where: unknown): unknown => {
    const { config: cfg, id, secondaryId } = pass;
    const lookup = LOOKUP_OPERATIONS.has(operation);
    if (lookup && cfg.uniqueStrategy === 'post-check') return where;
    if (lookup && cfg.uniqueStrategy === 'strict') {
      return {
        ...(where as Record<string, unknown> | undefined),
        ...buildTenantPredicate(cfg.tenantField, id, cfg.secondaryTenantField, secondaryId),
      };
    }
    // Prisma 5+ accepts extra filters next to the unique selector, so lookups stay lookups: no
    // rewrite to findFirst on another client that would escape the caller's transaction.
    const wrap =
      lookup || UNIQUE_MUTATIONS.has(operation) ? wrapWhereUniqueStrict : wrapWhereStrict;
    return wrap(where, cfg.tenantField, id, cfg.secondaryTenantField, secondaryId);
  };

  /** Applies one identity (tenant, then actor) to already materialized args. */
  const guardArgs = (
    args: Record<string, unknown>,
    pass: ScopePass,
    model: string | undefined,
    operation: string,
    tracker: NestedToOneTracker
  ): Record<string, unknown> => {
    const { config: cfg, id, secondaryId, root } = pass;
    const next = { ...args };

    if (!CREATE_OPERATIONS.has(operation)) {
      if (args.where !== undefined) {
        checkWhereSpoof(pass, model, operation, args.where);
        next.where = guardRelationFiltersInWhere(args.where, cfg, id, secondaryId, 0, model);
      }
      if (root && cfg.mode === 'enforce') next.where = scopeWhere(pass, operation, next.where);
    }

    const writeOpts = {
      secondaryTenantField: cfg.secondaryTenantField,
      secondaryTenantId: secondaryId,
      mode: cfg.mode,
      model,
      operation,
      config: cfg,
      maxDepth: cfg.maxDepth,
      lookups: true,
      onViolation: cfg.onViolation,
    };
    for (const key of ['data', 'create', 'update'] as const) {
      if (args[key] === undefined) continue;
      const creates = key === 'create' || (key === 'data' && CREATE_OPERATIONS.has(operation));
      const guard = !root
        ? guardNestedRelationWritesOnly
        : creates
          ? guardWriteData
          : guardMutationData;
      next[key] = guard(args[key], cfg.tenantField, id, writeOpts);
    }

    return guardNestedRelations(next, cfg, id, secondaryId, { model, operation, tracker });
  };

  /** A cursor on another tenant's row would reveal where that row sorts; treat it as not found. */
  const verifyCursors = async (
    args: Record<string, unknown>,
    pass: ScopePass,
    model: string | undefined,
    operation: string,
    verifyClient: PrismaLikeClient | undefined
  ): Promise<void> => {
    const { config: cfg, id, secondaryId } = pass;
    for (const { model: target, node } of collectCursors(args, cfg, model)) {
      const delegate = findDelegate(verifyClient, target);
      if (typeof delegate?.findUnique !== 'function') {
        const event = emitViolation(cfg, {
          code: 'CROSS_TENANT_SPOOF',
          model: target,
          operation,
          expectedTenantId: id,
          message: `Cannot verify the cursor on "${target}": pass the client via scopePrisma(prisma, config).`,
        });
        if (cfg.mode === 'enforce') {
          throw new CrossTenantSpoofError(event.message, {
            model: target,
            operation,
            expectedTenantId: id,
          });
        }
        continue;
      }
      const owned = await delegate.findUnique({
        where: wrapWhereUniqueStrict(
          node.cursor,
          cfg.tenantField,
          id,
          cfg.secondaryTenantField,
          secondaryId
        ),
        select: { [cfg.tenantField]: true },
      });
      if (owned) continue;
      const event = emitViolation(cfg, {
        code: 'CROSS_TENANT_SPOOF',
        model: target,
        operation,
        expectedTenantId: id,
        message: `Cursor on "${target}" does not point to a row of the active tenant.`,
      });
      if (event.mode === 'enforce') {
        node.where = { AND: [node.where ?? {}, { [cfg.tenantField]: { in: [] } }] };
      }
    }
  };

  const verifyResult = (
    result: unknown,
    pass: ScopePass,
    model: string | undefined,
    operation: string,
    tracker: NestedToOneTracker
  ): void => {
    const { config: cfg, id, secondaryId, root } = pass;
    const postCheck =
      root && LOOKUP_OPERATIONS.has(operation) && cfg.uniqueStrategy === 'post-check';
    // Shadow mode never changes the query, so foreign rows are reported when they come back.
    const observe = root && cfg.mode === 'shadow';
    if (!postCheck && !observe && tracker.requiredPaths.length === 0) return;
    const rootIsRelation = tracker.requiredPaths.some((path) => path.length === 0);
    assertOwnership(result, cfg.tenantField, id, {
      maxDepth: cfg.maxDepth,
      mode: cfg.mode,
      model,
      operation,
      secondaryTenantField: cfg.secondaryTenantField,
      secondaryTenantId: secondaryId,
      requireTenantField: postCheck || rootIsRelation,
      requiredTenantPaths: tracker.requiredPaths,
      onViolation: cfg.onViolation,
    });
  };

  const handleModelOperation = async (params: PrismaQueryHookParams) => {
    const { model, operation, query } = params;
    if (RAW_OPERATIONS.has(operation)) {
      return handleRawOperation(params);
    }

    const ctx = getScopeContext();
    if (ctx?.bypass) {
      assertBypassAllowed(ctx.bypass, resolved, operation);
      notifyBypassOnce(ctx.bypass);
      return query(params.args);
    }

    const safeArgs = (materialize(params.args) ?? {}) as Record<string, unknown>;
    const mode = hasModeOverrides
      ? resolveEffectiveMode(model, resolved, operation)
      : resolved.mode;
    const opConfig = mode === resolved.mode ? resolved : { ...resolved, mode };
    const scoped = isModelScoped(model, opConfig);

    const requireIdentity = (present: boolean, message: string): void => {
      if (present) return;
      const event = emitViolation(opConfig, {
        code: 'MISSING_CONTEXT',
        model,
        operation,
        expectedTenantId: ctx?.tenantId,
        message,
      });
      if (opConfig.mode === 'enforce') {
        throw new MissingScopeContextError(event.message, { model, operation });
      }
    };

    if (!ctx || ctx.tenantId.length === 0) {
      if (scoped) {
        requireIdentity(
          false,
          `Missing tenant context for ${model ?? 'unknown'}.${operation}(). Wrap execution in withTenant().`
        );
      } else {
        // Shared models are readable without a tenant, but not as a path into scoped ones.
        const config = { ...opConfig, missingContext: true };
        const pass: ScopePass = { config, id: '', secondaryId: undefined, root: false };
        guardArgs(safeArgs, pass, model, operation, createTracker());
      }
      return query(safeArgs);
    }

    if (scoped && opConfig.secondaryTenantField) {
      requireIdentity(
        ctx.secondaryTenantId !== undefined,
        `Missing required secondary tenant context "${opConfig.secondaryTenantField}" for ${operation}(). Pass secondaryTenantId via withScope().`
      );
    }

    if (opConfig.authorize) await runPolicyCheck(opConfig, ctx, model, operation, safeArgs);

    const actorScoped = scoped && isActorScoped(model, opConfig, ctx);
    if (actorScoped) {
      requireIdentity(
        ctx.actorId !== undefined,
        `Missing required actorId for "${opConfig.actorField}" in ${model ?? 'unknown'}.${operation}(). Pass actorId via withScope().`
      );
    }

    const known =
      READ_OPERATIONS.has(operation) ||
      LOOKUP_OPERATIONS.has(operation) ||
      CREATE_OPERATIONS.has(operation) ||
      UNIQUE_MUTATIONS.has(operation) ||
      MANY_MUTATIONS.has(operation);
    if (scoped && !known) {
      const event = emitViolation(opConfig, {
        code: 'RAW_QUERY_BLOCKED',
        model,
        operation,
        expectedTenantId: ctx.tenantId,
        message: `Operation ${model}.${operation}() is not supported by scopemw and is blocked on scoped models.`,
      });
      if (opConfig.mode === 'enforce') {
        throw new RawQueryBlockedError(operation, event.message, {
          model,
          expectedTenantId: ctx.tenantId,
        });
      }
      return query(safeArgs);
    }

    const passes: ScopePass[] = [
      { config: opConfig, id: ctx.tenantId, secondaryId: ctx.secondaryTenantId, root: scoped },
    ];
    const actorExempt = ctx.roles?.some((r) => opConfig.actorBypassRoles?.has(r.toLowerCase()));
    if (opConfig.actorField && !actorExempt && (ctx.actorId || opConfig.actorScopedModels)) {
      passes.push({
        config: {
          ...opConfig,
          tenantField: opConfig.actorField,
          secondaryTenantField: undefined,
          tenantRelation: false,
          scopedModels: opConfig.actorScopedModels ?? opConfig.scopedModels,
          actorPass: true,
          missingContext: !ctx.actorId,
        },
        id: ctx.actorId ?? '',
        secondaryId: undefined,
        root: actorScoped && ctx.actorId !== undefined,
      });
    }

    const verifyClient = clientForQuery(client, params);
    const payloads = [safeArgs.data, safeArgs.create, safeArgs.update].filter(
      (p) => p !== undefined
    );
    const detected = payloads.flatMap((payload) =>
      collectSchemaForeignKeys(payload, model, opConfig)
    );
    if (hasForeignKeys) {
      for (const payload of payloads) {
        await runForeignKeyCheck(
          opConfig,
          ctx,
          model,
          operation,
          payload,
          ctx.tenantId,
          ctx.secondaryTenantId,
          verifyClient,
          detected
        );
      }
    }
    if (detected.length > 0) {
      const inBatch = params.__internalParams?.transaction?.kind === 'batch';
      await verifySchemaForeignKeys(detected, passes, model, operation, verifyClient, inBatch);
    }

    const trackers = passes.map(createTracker);
    let nextArgs = safeArgs;
    const injectedRoot: string[][] = [];
    passes.forEach((pass, i) => {
      nextArgs = guardArgs(nextArgs, pass, model, operation, trackers[i]!);
      if (
        !pass.root ||
        pass.config.mode !== 'enforce' ||
        pass.config.uniqueStrategy !== 'post-check'
      )
        return;
      if (!LOOKUP_OPERATIONS.has(operation)) return;
      const fields = Object.keys(
        buildTenantPredicate(
          pass.config.tenantField,
          pass.id,
          pass.config.secondaryTenantField,
          pass.secondaryId
        )
      );
      for (const field of fields) {
        if (isPlainObject(nextArgs.select) && !nextArgs.select[field]) {
          nextArgs.select = { ...nextArgs.select, [field]: true };
          injectedRoot.push([field]);
        }
        if (isPlainObject(nextArgs.omit) && nextArgs.omit[field]) {
          nextArgs.omit = { ...nextArgs.omit, [field]: false };
          injectedRoot.push([field]);
        }
      }
    });
    if (operation === 'update' || operation === 'upsert') {
      const data = operation === 'update' ? safeArgs.data : safeArgs.update;
      await verifyReplacedRows(data, nextArgs.where, passes, model, operation, verifyClient);
    }
    for (const pass of passes) await verifyCursors(nextArgs, pass, model, operation, verifyClient);

    const result = await query(nextArgs);
    // Fluent calls (`findUnique().customer()`) return the relation itself: re-root recorded paths.
    const fluent = params.__internalParams?.dataPath?.filter((_, i) => i % 2 === 1) ?? [];
    if (fluent.length > 0) {
      const reroot = (paths: string[][]): string[][] =>
        paths
          .filter((path) => fluent.every((key, i) => path[i] === key))
          .map((path) => path.slice(fluent.length));
      for (const t of trackers) {
        t.requiredPaths.splice(0, Infinity, ...reroot(t.requiredPaths));
        t.injectedFieldPaths.splice(0, Infinity, ...reroot(t.injectedFieldPaths));
      }
    }
    passes.forEach((pass, i) => verifyResult(result, pass, model, operation, trackers[i]!));
    return stripInjectedPaths(result, [
      ...injectedRoot,
      ...trackers.flatMap((t) => t.injectedFieldPaths),
    ]);
  };

  return {
    name: 'scopemw',
    query: {
      $allModels: {
        $allOperations: handleModelOperation,
      },
      $allOperations: handleRawOperation,
    },
  };
}

export function scopePrisma<T extends PrismaLikeClient>(prisma: T, config: ScopeConfig = {}): T {
  return prisma.$extends(createPrismaScopeExtension(config, prisma)) as T;
}

export interface PrismaRlsOptions {
  readonly settingName?: string;
  readonly secondarySettingName?: string;
  readonly transactionOptions?: Record<string, unknown>;
}

export async function withPrismaRls<TClient extends PrismaLikeClient, TResult>(
  prisma: TClient,
  fn: (tx: TClient) => Promise<TResult>,
  options: PrismaRlsOptions = {}
): Promise<TResult> {
  const tenantId = requireTenantId();
  const ctx = getScopeContext();
  const settings = resolveRlsSettings(options, tenantId, ctx?.secondaryTenantId);
  if (typeof prisma.$transaction !== 'function') {
    throw new MissingScopeContextError('Prisma client does not expose $transaction().');
  }

  const runTx = async (tx: PrismaLikeClient): Promise<TResult> => {
    if (typeof tx.$executeRaw !== 'function') {
      throw new MissingScopeContextError(
        'Prisma transaction client does not expose $executeRaw().'
      );
    }
    const sqlStrings = Object.assign(['SELECT set_config(', ', ', ', true)'], {
      raw: ['SELECT set_config(', ', ', ', true)'],
    });

    for (const [name, value] of settings) {
      await withInternalRlsBypass(() => tx.$executeRaw!(sqlStrings, name, value));
    }
    return fn(tx as TClient);
  };

  if (options.transactionOptions) {
    return prisma.$transaction(runTx, options.transactionOptions);
  }
  return prisma.$transaction(runTx);
}
