import { AsyncLocalStorage } from 'node:async_hooks';
import { BypassAuditError, MissingScopeContextError } from './errors.js';
import type { BypassMeta, BypassOptions, TenantContext } from './types.js';

const scopeStorage = new AsyncLocalStorage<TenantContext>();
const internalRlsStorage = new AsyncLocalStorage<boolean>();
const rlsTxStorage = new AsyncLocalStorage<boolean>();
const MIN_BYPASS_REASON_LENGTH = 5;

let globalBypassAuditor: ((meta: BypassMeta) => void) | undefined;

function validateTenantId(tenantId: unknown): string {
  if (typeof tenantId !== 'string') {
    throw new MissingScopeContextError('Invalid tenantId: expected a non-empty string.');
  }
  const trimmed = tenantId.trim();
  if (trimmed.length === 0) {
    throw new MissingScopeContextError('Invalid tenantId: must not be empty or whitespace.');
  }
  return trimmed;
}

function validateOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new MissingScopeContextError(`Invalid ${field}: expected a string.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateOptionalRoles(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new MissingScopeContextError('Invalid roles: expected an array of strings.');
  }
  const normalized: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string') {
      throw new MissingScopeContextError('Invalid roles: every role must be a string.');
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) normalized.push(trimmed);
  }
  return normalized.length > 0 ? Object.freeze(normalized) : undefined;
}

function buildFrozenContext(input: string | Omit<TenantContext, 'bypass'>): TenantContext {
  if (typeof input === 'string') {
    return Object.freeze({ tenantId: validateTenantId(input) });
  }
  if (!input || typeof input !== 'object') {
    throw new MissingScopeContextError('Invalid scope context: expected an object with tenantId.');
  }
  const tenantId = validateTenantId(input.tenantId);
  const secondaryTenantId = validateOptionalString(input.secondaryTenantId, 'secondaryTenantId');
  const actorId = validateOptionalString(input.actorId, 'actorId');
  const requestId = validateOptionalString(input.requestId, 'requestId');
  const roles = validateOptionalRoles(input.roles);

  return Object.freeze({
    tenantId,
    ...(secondaryTenantId !== undefined ? { secondaryTenantId } : {}),
    ...(actorId !== undefined ? { actorId } : {}),
    ...(roles !== undefined ? { roles } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  });
}

export function registerGlobalBypassAuditor(fn: (meta: BypassMeta) => void): void {
  globalBypassAuditor = fn;
}

export function clearGlobalBypassAuditor(): void {
  globalBypassAuditor = undefined;
}

/** @internal */
export function withInternalRlsBypass<T>(fn: () => T): T {
  return internalRlsStorage.run(true, fn);
}

/** @internal */
export function isInternalRlsBypass(): boolean {
  return internalRlsStorage.getStore() === true;
}

/** @internal */
export function withRlsTransactionScope<T>(fn: () => T): T {
  return rlsTxStorage.run(true, fn);
}

/** @internal */
export function isInsideRlsTransaction(): boolean {
  return rlsTxStorage.getStore() === true;
}

export function withTenant<T>(tenantId: string, fn: () => T): T {
  const ctx = buildFrozenContext(tenantId);
  return scopeStorage.run(ctx, fn);
}

export function withScope<T>(ctx: Omit<TenantContext, 'bypass'>, fn: () => T): T {
  const frozen = buildFrozenContext(ctx);
  return scopeStorage.run(frozen, fn);
}

export function enterScope(ctx: string | Omit<TenantContext, 'bypass'>): void {
  const frozen = buildFrozenContext(ctx);
  scopeStorage.enterWith(frozen);
}

export function unsafeBypass<T>(
  opts: BypassOptions,
  fn: () => T,
  onBypass?: (meta: BypassMeta) => void
): T {
  if (!opts || typeof opts !== 'object') {
    throw new BypassAuditError('unsafeBypass() requires an options object with { reason, actor }.');
  }
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  const actor = typeof opts.actor === 'string' ? opts.actor.trim() : '';

  if (reason.length < MIN_BYPASS_REASON_LENGTH) {
    throw new BypassAuditError(
      `unsafeBypass() requires a descriptive reason of at least ${MIN_BYPASS_REASON_LENGTH} characters.`
    );
  }
  if (actor.length === 0) {
    throw new BypassAuditError('unsafeBypass() requires a non-empty actor identifier.');
  }

  const meta: BypassMeta = Object.freeze({
    reason,
    actor,
    timestamp: Date.now(),
  });

  if (globalBypassAuditor) {
    globalBypassAuditor(meta);
  }
  if (onBypass) {
    onBypass(meta);
  }

  const parent = scopeStorage.getStore();
  const nextCtx: TenantContext = Object.freeze({
    tenantId: parent?.tenantId ?? '',
    ...(parent?.secondaryTenantId !== undefined
      ? { secondaryTenantId: parent.secondaryTenantId }
      : {}),
    ...(parent?.actorId !== undefined ? { actorId: parent.actorId } : {}),
    ...(parent?.roles !== undefined ? { roles: parent.roles } : {}),
    ...(parent?.requestId !== undefined ? { requestId: parent.requestId } : {}),
    bypass: meta,
  });

  return scopeStorage.run(nextCtx, fn);
}

export function getScopeContext(): TenantContext | undefined {
  return scopeStorage.getStore();
}

export function isScopeBypassed(): boolean {
  return scopeStorage.getStore()?.bypass !== undefined;
}

export function requireTenantId(): string {
  const ctx = scopeStorage.getStore();
  if (!ctx || ctx.tenantId.length === 0) {
    throw new MissingScopeContextError();
  }
  return ctx.tenantId;
}
