import {
  getScopeContext,
  isInsideRlsTransaction,
  isInternalRlsBypass,
  requireTenantId,
  unsafeBypass,
  withInternalRlsBypass,
  withRlsTransactionScope,
  withScope,
  withTenant,
} from '../context.js';

export { getScopeContext, requireTenantId, unsafeBypass, withScope, withTenant };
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
  collectForeignKeyRefs,
  findUndeclaredScalarFkFields,
  guardMutationData,
  guardNestedRelations,
  guardNestedRelationWritesOnly,
  guardRelationFiltersInWhere,
  guardWriteData,
  hasScopedToOneSelection,
  inspectWhereForSpoofing,
  isActorScoped,
  isModelScoped,
  isPlainObject,
  PG_SETTING_NAME_RE,
  resolveEffectiveMode,
  resolveScopeConfig,
  stripInjectedPaths,
  wrapWhereStrict,
  wrapWhereUniqueStrict,
  type NestedToOneTracker,
} from '../guard.js';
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

const UNIQUE_OPERATIONS = new Set(['findUnique', 'findUniqueOrThrow']);
const CREATE_OPERATIONS = new Set(['create', 'createMany', 'createManyAndReturn']);
const SINGLE_UNIQUE_MUTATIONS = new Set(['update', 'delete']);
const MANY_MUTATIONS = new Set(['updateMany', 'updateManyAndReturn', 'deleteMany']);

const RAW_OPERATIONS = new Set([
  '$queryRaw',
  '$queryRawUnsafe',
  '$queryRawTyped',
  '$executeRaw',
  '$executeRawUnsafe',
  '$runCommandRaw',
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

function stripInjectedFields(result: unknown, injectedFields: readonly string[]): unknown {
  if (injectedFields.length === 0 || !isPlainObject(result)) {
    return result;
  }
  const cleaned = { ...result };
  for (let i = 0; i < injectedFields.length; i++) {
    delete cleaned[injectedFields[i]!];
  }
  return cleaned;
}

function createTracker(): NestedToOneTracker {
  return { requiredPaths: [], injectedFieldPaths: [] };
}

/**
 * Creates a Prisma v5/v6/v7 `$extends` query extension enforcing multi-tenant isolation.
 * Note: Omitting the optional 2nd `client` argument causes `uniqueStrategy: 'downgrade'` to
 * fall back to `wrapWhereUniqueStrict`; prefer `scopePrisma(prisma, config)` or pass `client`.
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

  const resolved = resolveScopeConfig(config);
  const hasModeOverrides = Object.keys(resolved.modelModes).length > 0 || Boolean(resolved.enforceOperations?.size);
  const hasForeignKeys = Object.keys(resolved.foreignKeyMap).length > 0 || resolved.strictForeignKeys;
  const notifiedBypasses = new WeakSet<BypassMeta>();

  const notifyBypassOnce = (meta: BypassMeta): void => {
    if (!resolved.onBypass || notifiedBypasses.has(meta)) return;
    notifiedBypasses.add(meta);
    resolved.onBypass(meta);
  };

  const handleRawOperation = async ({ operation, args, query }: PrismaQueryHookParams) => {
    if (isInternalRlsBypass()) {
      return query(args);
    }

    const ctx = getScopeContext();
    if (ctx?.bypass) {
      assertBypassAllowed(ctx.bypass, resolved, operation);
      notifyBypassOnce(ctx.bypass);
      return query(args);
    }

    if (resolved.blockRawQueries && RAW_OPERATIONS.has(operation)) {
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
    secondaryId: string | undefined
  ): Promise<void> => {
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
      const delegateKey = lowerFirst(targetModel);
      const lowerTarget = targetModel.toLowerCase();
      const matchedKey =
        client && !(delegateKey in client) && !(targetModel in client)
          ? Object.keys(client).find((k) => k.toLowerCase() === lowerTarget)
          : undefined;
      const delegate =
        (client?.[delegateKey] as Record<string, (a: Record<string, unknown>) => Promise<unknown>> | undefined) ??
        (client?.[targetModel] as Record<string, (a: Record<string, unknown>) => Promise<unknown>> | undefined) ??
        (matchedKey
          ? (client?.[matchedKey] as Record<string, (a: Record<string, unknown>) => Promise<unknown>> | undefined)
          : undefined);

      if (!delegate || (typeof delegate.count !== 'function' && typeof delegate.findMany !== 'function')) {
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

  const checkWhereSpoof = (
    opConfig: ResolvedScopeConfig,
    model: string | undefined,
    operation: string,
    where: unknown,
    tenantId: string,
    secondaryId: string | undefined,
    actorField?: string,
    actorId?: string
  ): void => {
    const spoof = inspectWhereForSpoofing(
      where,
      opConfig.tenantField,
      tenantId,
      opConfig.maxDepth,
      opConfig.secondaryTenantField,
      secondaryId
    );
    if (spoof.spoofed) {
      const event = emitViolation(opConfig, {
        code: 'CROSS_TENANT_SPOOF',
        model,
        operation,
        expectedTenantId: tenantId,
        attemptedTenantId: spoof.attemptedTenantId,
        message: spoof.reason ?? `Cross-tenant spoof in ${model}.${operation}().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new CrossTenantSpoofError(event.message, {
          model,
          operation,
          expectedTenantId: tenantId,
          attemptedTenantId: spoof.attemptedTenantId,
        });
      }
    }

    if (actorField && actorId) {
      const actorSpoof = inspectWhereForSpoofing(where, actorField, actorId, opConfig.maxDepth);
      if (actorSpoof.spoofed) {
        const event = emitViolation(opConfig, {
          code: 'CROSS_TENANT_SPOOF',
          model,
          operation,
          expectedTenantId: actorId,
          attemptedTenantId: actorSpoof.attemptedTenantId,
          message: actorSpoof.reason ?? `Actor spoof on "${actorField}" in ${model}.${operation}().`,
        });
        if (opConfig.mode === 'enforce') {
          throw new CrossTenantSpoofError(event.message, {
            model,
            operation,
            expectedTenantId: actorId,
            attemptedTenantId: actorSpoof.attemptedTenantId,
          });
        }
      }
    }
  };

  const handleModelOperation = async ({ model, operation, args, query }: PrismaQueryHookParams) => {
    if (isInternalRlsBypass() && RAW_OPERATIONS.has(operation)) {
      return query(args);
    }

    const ctx = getScopeContext();

    if (ctx?.bypass) {
      assertBypassAllowed(ctx.bypass, resolved, operation);
      notifyBypassOnce(ctx.bypass);
      return query(args);
    }

    if (RAW_OPERATIONS.has(operation)) {
      return handleRawOperation({ model, operation, args, query });
    }

    const safeArgs: Record<string, unknown> = isPlainObject(args) ? args : {};
    const opConfig = hasModeOverrides
      ? (() => {
          const m = resolveEffectiveMode(model, resolved, operation);
          return m === resolved.mode ? resolved : { ...resolved, mode: m };
        })()
      : resolved;
    const scoped = isModelScoped(model, opConfig);





    if (!scoped) {
      if (!ctx?.tenantId) {
        return query(safeArgs);
      }

      if (opConfig.authorize) await runPolicyCheck(opConfig, ctx, model, operation, safeArgs);

      const tenantId = ctx.tenantId;
      const secondaryId = ctx.secondaryTenantId;
      let nextArgs: Record<string, unknown> = { ...safeArgs };

      if (safeArgs.where !== undefined) {
        checkWhereSpoof(opConfig, model, operation, safeArgs.where, tenantId, secondaryId);
        if (opConfig.mode === 'enforce') {
          nextArgs.where = guardRelationFiltersInWhere(
            safeArgs.where,
            opConfig,
            tenantId,
            secondaryId
          );
        }
      }

      const nestedWriteOpts = {
        secondaryTenantField: opConfig.secondaryTenantField,
        secondaryTenantId: secondaryId,
        mode: opConfig.mode,
        model,
        operation,
        config: opConfig,
        maxDepth: opConfig.maxDepth,
        onViolation: opConfig.onViolation,
      };
      if (safeArgs.data !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.data, tenantId, secondaryId);
        nextArgs.data = guardNestedRelationWritesOnly(
          safeArgs.data,
          opConfig.tenantField,
          tenantId,
          nestedWriteOpts
        );
      }
      if (safeArgs.create !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.create, tenantId, secondaryId);
        nextArgs.create = guardNestedRelationWritesOnly(
          safeArgs.create,
          opConfig.tenantField,
          tenantId,
          nestedWriteOpts
        );
      }
      if (safeArgs.update !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.update, tenantId, secondaryId);
        nextArgs.update = guardNestedRelationWritesOnly(
          safeArgs.update,
          opConfig.tenantField,
          tenantId,
          nestedWriteOpts
        );
      }

      if (isPlainObject(nextArgs.include) || isPlainObject(nextArgs.select)) {
        const tracker = createTracker();
        nextArgs = guardNestedRelations(
          nextArgs,
          opConfig,
          tenantId,
          secondaryId,
          0,
          new WeakSet(),
          { model, operation },
          tracker
        );
        const result = await query(nextArgs);
        if (tracker.requiredPaths.length > 0 || hasScopedToOneSelection(nextArgs, opConfig)) {
          const verified = assertOwnership(result, opConfig.tenantField, tenantId, {
            maxDepth: opConfig.maxDepth,
            mode: opConfig.mode,
            model,
            operation,
            secondaryTenantField: opConfig.secondaryTenantField,
            secondaryTenantId: secondaryId,
            requiredTenantPaths: tracker.requiredPaths,
            onViolation: opConfig.onViolation,
          });
          return stripInjectedPaths(verified, tracker.injectedFieldPaths);
        }
        return result;
      }

      return query(nextArgs);
    }

    // Fail-closed: active tenant context required for every scoped model
    if (!ctx || ctx.tenantId.length === 0) {
      const event = emitViolation(opConfig, {
        code: 'MISSING_CONTEXT',
        model,
        operation,
        message: `Missing tenant context for ${model ?? 'unknown'}.${operation}(). Wrap execution in withTenant().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new MissingScopeContextError(event.message, { model, operation });
      }
      return query(safeArgs);
    }

    if (opConfig.secondaryTenantField && !ctx.secondaryTenantId) {
      const event = emitViolation(opConfig, {
        code: 'MISSING_CONTEXT',
        model,
        operation,
        expectedTenantId: ctx.tenantId,
        message: `Missing required secondary tenant context "${opConfig.secondaryTenantField}" for ${operation}(). Pass secondaryTenantId via withScope().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new MissingScopeContextError(event.message, { model, operation });
      }
    }

    if (opConfig.authorize) await runPolicyCheck(opConfig, ctx, model, operation, safeArgs);

    const actorScoped = isActorScoped(model, opConfig, ctx);
    const activeActorField = actorScoped ? opConfig.actorField : undefined;
    if (actorScoped && !ctx.actorId) {
      const event = emitViolation(opConfig, {
        code: 'MISSING_CONTEXT',
        model,
        operation,
        expectedTenantId: ctx.tenantId,
        message: `Missing required actorId for "${opConfig.actorField}" in ${model ?? 'unknown'}.${operation}(). Pass actorId via withScope().`,
      });
      if (opConfig.mode === 'enforce') {
        throw new MissingScopeContextError(event.message, { model, operation });
      }
    }
    const actorId = actorScoped ? ctx.actorId : undefined;

    const tenantId = ctx.tenantId;
    const secondaryId = ctx.secondaryTenantId;
    const hasSelections = safeArgs.include !== undefined || safeArgs.select !== undefined;

    if (READ_OPERATIONS.has(operation) && !hasSelections) {
      checkWhereSpoof(opConfig, model, operation, safeArgs.where, tenantId, secondaryId, activeActorField, actorId);
      if (opConfig.mode !== 'enforce') {
        return query(safeArgs);
      }
      const nextArgs: Record<string, unknown> = { ...safeArgs };
      const guardedWhere =
        safeArgs.where !== undefined
          ? guardRelationFiltersInWhere(safeArgs.where, opConfig, tenantId, secondaryId)
          : safeArgs.where;
      const scopedWhere = wrapWhereStrict(
        guardedWhere,
        opConfig.tenantField,
        tenantId,
        opConfig.secondaryTenantField,
        secondaryId
      );
      nextArgs.where = activeActorField && actorId
        ? wrapWhereStrict(scopedWhere, activeActorField, actorId)
        : scopedWhere;
      return query(nextArgs);
    }

    const writeOpts = {
      secondaryTenantField: opConfig.secondaryTenantField,
      secondaryTenantId: secondaryId,
      mode: opConfig.mode,
      model,
      operation,
      config: opConfig,
      maxDepth: opConfig.maxDepth,
      onViolation: opConfig.onViolation,
    };

    const actorWriteOpts = {
      mode: opConfig.mode,
      model,
      operation,
      maxDepth: opConfig.maxDepth,
      onViolation: opConfig.onViolation,
    };

    const applyActorWhere = (where: unknown, unique: boolean): unknown => {
      if (!activeActorField || !actorId) return where;
      return unique
        ? wrapWhereUniqueStrict(where, activeActorField, actorId)
        : wrapWhereStrict(where, activeActorField, actorId);
    };

    const applyActorWrite = (data: unknown, isCreate: boolean): unknown => {
      if (!activeActorField || !actorId) return data;
      return isCreate
        ? guardWriteData(data, activeActorField, actorId, actorWriteOpts)
        : guardMutationData(data, activeActorField, actorId, actorWriteOpts);
    };

    const verifyToOneIfNeeded = (
      result: unknown,
      finalArgs: Record<string, unknown>,
      tracker?: NestedToOneTracker
    ): unknown => {
      if (
        tracker &&
        (tracker.requiredPaths.length > 0 || hasScopedToOneSelection(finalArgs, opConfig))
      ) {
        const verified = assertOwnership(result, opConfig.tenantField, tenantId, {
          maxDepth: opConfig.maxDepth,
          mode: opConfig.mode,
          model,
          operation,
          secondaryTenantField: opConfig.secondaryTenantField,
          secondaryTenantId: secondaryId,
          requiredTenantPaths: tracker.requiredPaths,
          onViolation: opConfig.onViolation,
        });
        return stripInjectedPaths(verified, tracker.injectedFieldPaths);
      }
      return result;
    };

    const prepareWhere = (rawWhere: unknown): unknown => {
      if (rawWhere === undefined || opConfig.mode !== 'enforce') return rawWhere;
      return guardRelationFiltersInWhere(rawWhere, opConfig, tenantId, secondaryId);
    };

    // 1. Standard Read Operations
    if (READ_OPERATIONS.has(operation)) {
      checkWhereSpoof(opConfig, model, operation, safeArgs.where, tenantId, secondaryId, activeActorField, actorId);

      let nextArgs: Record<string, unknown> = { ...safeArgs };
      if (opConfig.mode === 'enforce') {
        const guardedWhere = prepareWhere(safeArgs.where);
        const scopedWhere = wrapWhereStrict(
          guardedWhere,
          opConfig.tenantField,
          tenantId,
          opConfig.secondaryTenantField,
          secondaryId
        );
        nextArgs.where = activeActorField && actorId
          ? wrapWhereStrict(scopedWhere, activeActorField, actorId)
          : scopedWhere;
      }

      if (!hasSelections) {
        return query(nextArgs);
      }

      const tracker = createTracker();
      nextArgs = guardNestedRelations(
        nextArgs,
        opConfig,
        tenantId,
        secondaryId,
        0,
        new WeakSet(),
        { model, operation },
        tracker
      );

      const result = await query(nextArgs);
      return verifyToOneIfNeeded(result, nextArgs, tracker);
    }

    // 2. Unique Lookups (findUnique / findUniqueOrThrow)
    if (UNIQUE_OPERATIONS.has(operation)) {
      checkWhereSpoof(opConfig, model, operation, safeArgs.where, tenantId, secondaryId, activeActorField, actorId);

      const tracker = hasSelections ? createTracker() : undefined;
      const nextArgs = hasSelections
        ? guardNestedRelations(
            { ...safeArgs },
            opConfig,
            tenantId,
            secondaryId,
            0,
            new WeakSet(),
            { model, operation },
            tracker
          )
        : { ...safeArgs };

      if (opConfig.uniqueStrategy === 'downgrade' && opConfig.mode === 'enforce') {
        const downgradedOp = operation === 'findUniqueOrThrow' ? 'findFirstOrThrow' : 'findFirst';
        const delegateKey = model ? lowerFirst(model) : '';
        const delegate =
          (client?.[delegateKey] as Record<string, (a: Record<string, unknown>) => Promise<unknown>> | undefined) ??
          (model
            ? (client?.[model] as Record<string, (a: Record<string, unknown>) => Promise<unknown>> | undefined)
            : undefined);

        const guardedWhere = prepareWhere(safeArgs.where);
        let result: unknown;
        if (!isInsideRlsTransaction() && delegate && typeof delegate[downgradedOp] === 'function') {
          nextArgs.where = applyActorWhere(
            wrapWhereStrict(
              guardedWhere,
              opConfig.tenantField,
              tenantId,
              opConfig.secondaryTenantField,
              secondaryId
            ),
            false
          );
          result = await delegate[downgradedOp]!(nextArgs);
        } else {
          nextArgs.where = applyActorWhere(
            wrapWhereUniqueStrict(
              guardedWhere,
              opConfig.tenantField,
              tenantId,
              opConfig.secondaryTenantField,
              secondaryId
            ),
            true
          );
          result = await query(nextArgs);
        }
        return verifyToOneIfNeeded(result, nextArgs, tracker);
      }

      if (opConfig.uniqueStrategy === 'strict' && opConfig.mode === 'enforce') {
        const guardedWhere = prepareWhere(safeArgs.where);
        const existingWhere = isPlainObject(guardedWhere) ? { ...guardedWhere } : {};
        existingWhere[opConfig.tenantField] = tenantId;
        if (opConfig.secondaryTenantField && secondaryId) {
          existingWhere[opConfig.secondaryTenantField] = secondaryId;
        }
        if (activeActorField && actorId) {
          existingWhere[activeActorField] = actorId;
        }
        nextArgs.where = existingWhere;
        const result = await query(nextArgs);
        return verifyToOneIfNeeded(result, nextArgs, tracker);
      }

      // 'post-check': ensure tenantField (+ secondaryTenantField + actorField) are selected
      const injectedFields: string[] = [];
      if (opConfig.mode === 'enforce' && isPlainObject(nextArgs.select)) {
        const nextSelect: Record<string, unknown> = { ...nextArgs.select };
        if (!nextSelect[opConfig.tenantField]) {
          nextSelect[opConfig.tenantField] = true;
          injectedFields.push(opConfig.tenantField);
        }
        if (opConfig.secondaryTenantField && secondaryId && !nextSelect[opConfig.secondaryTenantField]) {
          nextSelect[opConfig.secondaryTenantField] = true;
          injectedFields.push(opConfig.secondaryTenantField);
        }
        if (activeActorField && actorId && !nextSelect[activeActorField]) {
          nextSelect[activeActorField] = true;
          injectedFields.push(activeActorField);
        }
        nextArgs.select = nextSelect;
      }

      const result = await query(nextArgs);
      if (result === null || result === undefined) {
        return result;
      }

      assertOwnership(result, opConfig.tenantField, tenantId, {
        maxDepth: opConfig.maxDepth,
        mode: opConfig.mode,
        model,
        operation,
        secondaryTenantField: opConfig.secondaryTenantField,
        secondaryTenantId: secondaryId,
        requireTenantField: true,
        requiredTenantPaths: tracker?.requiredPaths,
        onViolation: opConfig.onViolation,
      });

      if (activeActorField && actorId) {
        assertOwnership(result, activeActorField, actorId, {
          maxDepth: opConfig.maxDepth,
          mode: opConfig.mode,
          model,
          operation,
          requireTenantField: true,
          onViolation: opConfig.onViolation,
        });
      }

      const strippedRoot = stripInjectedFields(result, injectedFields);
      return tracker ? stripInjectedPaths(strippedRoot, tracker.injectedFieldPaths) : strippedRoot;
    }

    // 3. Create Operations
    if (CREATE_OPERATIONS.has(operation)) {
      let nextArgs: Record<string, unknown> = { ...safeArgs };
      if (safeArgs.data !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.data, tenantId, secondaryId);
        nextArgs.data = applyActorWrite(
          guardWriteData(safeArgs.data, opConfig.tenantField, tenantId, writeOpts),
          true
        );
      }
      if (!hasSelections) {
        return query(nextArgs);
      }
      const tracker = createTracker();
      nextArgs = guardNestedRelations(
        nextArgs,
        opConfig,
        tenantId,
        secondaryId,
        0,
        new WeakSet(),
        { model, operation },
        tracker
      );
      const result = await query(nextArgs);
      return verifyToOneIfNeeded(result, nextArgs, tracker);
    }

    // 4. Upsert
    if (operation === 'upsert') {
      checkWhereSpoof(opConfig, model, operation, safeArgs.where, tenantId, secondaryId, activeActorField, actorId);

      let nextArgs: Record<string, unknown> = { ...safeArgs };
      if (opConfig.mode === 'enforce') {
        const guardedWhere = prepareWhere(safeArgs.where);
        nextArgs.where = applyActorWhere(
          wrapWhereUniqueStrict(
            guardedWhere,
            opConfig.tenantField,
            tenantId,
            opConfig.secondaryTenantField,
            secondaryId
          ),
          true
        );
      }
      if (safeArgs.create !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.create, tenantId, secondaryId);
        nextArgs.create = applyActorWrite(
          guardWriteData(safeArgs.create, opConfig.tenantField, tenantId, writeOpts),
          true
        );
      }
      if (safeArgs.update !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.update, tenantId, secondaryId);
        nextArgs.update = applyActorWrite(
          guardMutationData(safeArgs.update, opConfig.tenantField, tenantId, writeOpts),
          false
        );
      }
      if (!hasSelections) {
        return query(nextArgs);
      }
      const tracker = createTracker();
      nextArgs = guardNestedRelations(
        nextArgs,
        opConfig,
        tenantId,
        secondaryId,
        0,
        new WeakSet(),
        { model, operation },
        tracker
      );
      const result = await query(nextArgs);
      return verifyToOneIfNeeded(result, nextArgs, tracker);
    }

    // 5. Update / Delete Operations
    if (SINGLE_UNIQUE_MUTATIONS.has(operation) || MANY_MUTATIONS.has(operation)) {
      checkWhereSpoof(opConfig, model, operation, safeArgs.where, tenantId, secondaryId, activeActorField, actorId);

      let nextArgs: Record<string, unknown> = { ...safeArgs };
      if (safeArgs.data !== undefined) {
        if (hasForeignKeys) await runForeignKeyCheck(opConfig, ctx, model, operation, safeArgs.data, tenantId, secondaryId);
        nextArgs.data = applyActorWrite(
          guardMutationData(safeArgs.data, opConfig.tenantField, tenantId, writeOpts),
          false
        );
      }

      if (opConfig.mode === 'enforce') {
        const guardedWhere = prepareWhere(safeArgs.where);
        const isUniqueMut = SINGLE_UNIQUE_MUTATIONS.has(operation);
        nextArgs.where = applyActorWhere(
          isUniqueMut
            ? wrapWhereUniqueStrict(
                guardedWhere,
                opConfig.tenantField,
                tenantId,
                opConfig.secondaryTenantField,
                secondaryId
              )
            : wrapWhereStrict(
                guardedWhere,
                opConfig.tenantField,
                tenantId,
                opConfig.secondaryTenantField,
                secondaryId
              ),
          isUniqueMut
        );
      }

      if (!hasSelections) {
        return query(nextArgs);
      }

      const tracker = createTracker();
      nextArgs = guardNestedRelations(
        nextArgs,
        opConfig,
        tenantId,
        secondaryId,
        0,
        new WeakSet(),
        { model, operation },
        tracker
      );

      const result = await query(nextArgs);
      return verifyToOneIfNeeded(result, nextArgs, tracker);
    }

    return query(safeArgs);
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
  const settingName = options.settingName ?? 'app.current_tenant_id';

  if (!PG_SETTING_NAME_RE.test(settingName)) {
    throw new Error(`Invalid PostgreSQL RLS setting name: "${settingName}".`);
  }
  if (options.secondarySettingName && !PG_SETTING_NAME_RE.test(options.secondarySettingName)) {
    throw new Error(`Invalid PostgreSQL secondary RLS setting name: "${options.secondarySettingName}".`);
  }
  if (typeof prisma.$transaction !== 'function') {
    throw new MissingScopeContextError('Prisma client does not expose $transaction().');
  }

  const runTx = async (tx: PrismaLikeClient): Promise<TResult> => {
    if (typeof tx.$executeRaw !== 'function') {
      throw new MissingScopeContextError('Prisma transaction client does not expose $executeRaw().');
    }
    const sqlStrings = Object.assign(['SELECT set_config(', ', ', ', true)'], {
      raw: ['SELECT set_config(', ', ', ', true)'],
    });

    await withInternalRlsBypass(() => tx.$executeRaw!(sqlStrings, settingName, tenantId));

    if (options.secondarySettingName && ctx?.secondaryTenantId) {
      await withInternalRlsBypass(() =>
        tx.$executeRaw!(sqlStrings, options.secondarySettingName!, ctx.secondaryTenantId!)
      );
    }

    return withRlsTransactionScope(() => fn(tx as TClient));
  };

  if (options.transactionOptions) {
    return prisma.$transaction(runTx, options.transactionOptions);
  }
  return prisma.$transaction(runTx);
}
