import { AsyncLocalStorage } from 'node:async_hooks';
import { BypassAuditError, MissingScopeContextError, ScopeReentryError } from './errors.js';
import type { BypassMeta, BypassOptions, TenantContext } from './types.js';

const scopeStorage = new AsyncLocalStorage<TenantContext>();
const internalRlsStorage = new AsyncLocalStorage<boolean>();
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
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MissingScopeContextError('Invalid tenantId: must not contain control characters.');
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
  return internalRlsStorage.run(true, () => settleInScope(fn()));
}

/** @internal */
export function isInternalRlsBypass(): boolean {
  return internalRlsStorage.getStore() === true;
}

/**
 * ORM queries are lazy thenables: they only run when awaited, which would be after the scope has
 * ended. Start them while the scope is still active.
 */
function settleInScope<T>(result: T): T {
  if (
    result !== null &&
    typeof result === 'object' &&
    !(result instanceof Promise) &&
    typeof (result as { then?: unknown }).then === 'function'
  ) {
    return new Promise((resolve, reject) => {
      (result as unknown as PromiseLike<unknown>).then(resolve, reject);
    }) as T;
  }
  return result;
}

function assertNoTenantSwitch(next: TenantContext): void {
  const current = scopeStorage.getStore();
  if (!current || current.bypass || current.tenantId.length === 0) return;
  const switched =
    current.tenantId !== next.tenantId ||
    (current.secondaryTenantId !== undefined && current.secondaryTenantId !== next.secondaryTenantId);
  if (switched) {
    throw new ScopeReentryError(
      `Refusing to switch tenant scope from "${current.tenantId}" to "${next.tenantId}" inside a running scope. Use unsafeSwitchTenant() for an audited switch.`,
      { expectedTenantId: current.tenantId, attemptedTenantId: next.tenantId }
    );
  }
}

/**
 * Runs `fn` inside a tenant scope. Entering the tenant that is already active keeps the current
 * context (actor, roles, workspace); entering a different one throws `ScopeReentryError`.
 */
export function withTenant<T>(tenantId: string, fn: () => T): T {
  const ctx = buildFrozenContext(tenantId);
  const current = scopeStorage.getStore();
  if (current && !current.bypass && current.tenantId === ctx.tenantId) {
    return settleInScope(fn());
  }
  assertNoTenantSwitch(ctx);
  return scopeStorage.run(ctx, () => settleInScope(fn()));
}

export function withScope<T>(ctx: Omit<TenantContext, 'bypass'>, fn: () => T): T {
  const frozen = buildFrozenContext(ctx);
  assertNoTenantSwitch(frozen);
  return scopeStorage.run(frozen, () => settleInScope(fn()));
}

/**
 * Binds the scope to the rest of the current async execution with `AsyncLocalStorage.enterWith()`.
 * For scripts and REPLs only: inside a server it can outlive the request. Prefer `withScope()`.
 */
export function enterScope(ctx: string | Omit<TenantContext, 'bypass'>): void {
  const frozen = buildFrozenContext(ctx);
  assertNoTenantSwitch(frozen);
  scopeStorage.enterWith(frozen);
}

/** Audited escape hatch for running `fn` as another tenant from inside a running scope. */
export function unsafeSwitchTenant<T>(
  opts: BypassOptions,
  ctx: string | Omit<TenantContext, 'bypass'>,
  fn: () => T,
  onBypass?: (meta: BypassMeta) => void
): T {
  const frozen = buildFrozenContext(ctx);
  return unsafeBypass(
    opts,
    () => scopeStorage.run(frozen, () => settleInScope(fn())),
    onBypass
  );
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

  return scopeStorage.run(nextCtx, () => settleInScope(fn()));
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
