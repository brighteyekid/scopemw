import type { ScopeErrorCode } from './types.js';

export interface ScopeErrorMetadata {
  readonly model?: string;
  readonly operation?: string;
  readonly expectedTenantId?: string;
  readonly attemptedTenantId?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
}

// Spelled out because the published bundle is minified, which renames the classes.
const ERROR_NAMES: Record<ScopeErrorCode, string> = {
  MISSING_CONTEXT: 'MissingScopeContextError',
  CROSS_TENANT_SPOOF: 'CrossTenantSpoofError',
  RAW_QUERY_BLOCKED: 'RawQueryBlockedError',
  OWNERSHIP_MISMATCH: 'OwnershipMismatchError',
  BYPASS_AUDIT_INVALID: 'BypassAuditError',
  POLICY_DENIED: 'PolicyDeniedError',
  SCOPE_REENTRY: 'ScopeReentryError',
};

export class ScopeError extends Error {
  public readonly code: ScopeErrorCode;
  public readonly httpStatus: number;
  public readonly model?: string;
  public readonly operation?: string;
  public readonly expectedTenantId?: string;
  public readonly attemptedTenantId?: unknown;
  public readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: ScopeErrorCode, message: string, httpStatus = 403, meta?: ScopeErrorMetadata) {
    super(message);
    this.name = ERROR_NAMES[code];
    this.code = code;
    this.httpStatus = httpStatus;
    if (meta) {
      this.model = meta.model;
      this.operation = meta.operation;
      this.expectedTenantId = meta.expectedTenantId;
      this.attemptedTenantId = meta.attemptedTenantId;
      this.details = meta.details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class MissingScopeContextError extends ScopeError {
  constructor(
    message = 'Tenant scope context is missing. Wrap execution in withTenant() or withScope().',
    meta?: ScopeErrorMetadata
  ) {
    super('MISSING_CONTEXT', message, 500, meta);
  }
}

export class CrossTenantSpoofError extends ScopeError {
  constructor(message: string, meta?: ScopeErrorMetadata) {
    super('CROSS_TENANT_SPOOF', message, 403, meta);
  }
}

export class RawQueryBlockedError extends ScopeError {
  constructor(
    operation = '$queryRawUnsafe',
    message = `Raw query "${operation}" is blocked on a tenant-scoped client. Wrap intentional cross-tenant queries in unsafeBypass().`,
    meta?: ScopeErrorMetadata
  ) {
    super('RAW_QUERY_BLOCKED', message, 403, { ...meta, operation });
  }
}

export class OwnershipMismatchError extends ScopeError {
  constructor(message: string, meta?: ScopeErrorMetadata) {
    super('OWNERSHIP_MISMATCH', message, 403, meta);
  }
}

export class BypassAuditError extends ScopeError {
  constructor(message: string, meta?: ScopeErrorMetadata) {
    super('BYPASS_AUDIT_INVALID', message, 500, meta);
  }
}

export class PolicyDeniedError extends ScopeError {
  constructor(message = 'Access denied by scopemw authorize policy.', meta?: ScopeErrorMetadata) {
    super('POLICY_DENIED', message, 403, meta);
  }
}

/** Code already running inside one tenant tried to enter another tenant. */
export class ScopeReentryError extends ScopeError {
  constructor(message: string, meta?: ScopeErrorMetadata) {
    super('SCOPE_REENTRY', message, 500, meta);
  }
}
