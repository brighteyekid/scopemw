import type { SchemaInfo } from './schema.js';

export type ScopeMode = 'enforce' | 'shadow';
export type UniqueStrategy = 'downgrade' | 'post-check' | 'strict';
export type RelationKind = 'one' | 'many';
export type ForeignKeyMode = 'verify' | 'reject';

export type RelationTarget =
  | string
  | {
      readonly model: string;
      readonly kind?: RelationKind;
    };

export interface ResolvedRelationTarget {
  readonly model: string;
  readonly kind: RelationKind;
}

export type ForeignKeyRule =
  | string
  | {
      readonly model: string;
      readonly targetField?: string;
      readonly mode?: ForeignKeyMode;
    };

export interface ResolvedForeignKeyRule {
  readonly model: string;
  readonly targetField: string;
  readonly mode?: ForeignKeyMode;
}

export interface TenantContext {
  readonly tenantId: string;
  readonly secondaryTenantId?: string;
  readonly actorId?: string;
  readonly roles?: readonly string[];
  readonly requestId?: string;
  readonly bypass?: BypassMeta;
}

export interface BypassMeta {
  readonly reason: string;
  readonly actor: string;
  readonly timestamp: number;
}

export interface BypassOptions {
  readonly reason: string;
  readonly actor: string;
}

export type ViolationCode =
  | 'MISSING_CONTEXT'
  | 'CROSS_TENANT_SPOOF'
  | 'RAW_QUERY_BLOCKED'
  | 'OWNERSHIP_MISMATCH'
  | 'POLICY_DENIED';

export type ScopeErrorCode = ViolationCode | 'BYPASS_AUDIT_INVALID' | 'SCOPE_REENTRY';

export interface ViolationEvent {
  readonly code: ViolationCode;
  readonly mode: ScopeMode;
  readonly model?: string;
  readonly operation?: string;
  readonly expectedTenantId?: string;
  readonly attemptedTenantId?: unknown;
  readonly message: string;
  readonly stack?: string;
}

export interface PolicyCheckContext {
  readonly ctx: TenantContext;
  readonly model?: string;
  readonly operation: string;
  readonly args?: unknown;
}

export interface PolicyEvaluatorConfig {
  /** Map of role -> allowed operations (e.g. `{ viewer: ['findMany', 'findFirst', 'select'], editor: ['create', 'update'], admin: ['*'] }`). */
  readonly rolePermissions?: Readonly<Record<string, readonly string[]>>;
  /** Transitive role inheritance (e.g. `{ admin: ['editor'], editor: ['viewer'] }`). */
  readonly roleInherits?: Readonly<Record<string, readonly string[]>>;
  /** Per-model role allowlist (e.g. `{ Billing: ['admin', 'finance'] }`). */
  readonly modelRoles?: Readonly<Record<string, readonly string[]>>;
}

export interface PostgresRlsConfig {
  readonly settingName?: string;
  readonly secondarySettingName?: string;
}

export interface ScopeConfig {
  readonly tenantField?: string;
  readonly secondaryTenantField?: string;
  readonly actorField?: string;
  readonly actorScopedModels?: ReadonlySet<string> | readonly string[];
  readonly actorBypassRoles?: ReadonlySet<string> | readonly string[];
  readonly authorize?: (req: PolicyCheckContext) => boolean | Promise<boolean>;
  readonly scopedModels?: ReadonlySet<string> | readonly string[];
  readonly excludeModels?: ReadonlySet<string> | readonly string[];
  readonly relationMap?: Readonly<Record<string, RelationTarget>>;
  /**
   * Prisma relation field backed by `tenantField` (e.g. `organization` for `orgId`). Detected
   * automatically; `false` states that no model has one.
   */
  readonly tenantRelation?: string | false;
  readonly foreignKeyMap?: Readonly<Record<string, ForeignKeyRule>>;
  readonly strictForeignKeys?: boolean;
  readonly allowedScalarIdFields?: ReadonlySet<string> | readonly string[];
  readonly mode?: ScopeMode;
  readonly modelModes?: Readonly<Record<string, ScopeMode>>;
  readonly enforceOperations?: ReadonlySet<string> | readonly string[];
  readonly allowBypass?: boolean;
  readonly allowedBypassActors?: ReadonlySet<string> | readonly string[];
  readonly uniqueStrategy?: UniqueStrategy;
  readonly blockRawQueries?: boolean;
  readonly maxDepth?: number;
  readonly postgresRls?: PostgresRlsConfig | boolean;
  readonly onViolation?: (event: ViolationEvent) => void;
  readonly onBypass?: (meta: BypassMeta) => void;
}

export interface DrizzleOperators {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly eq: (column: any, value: any) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly and: (...conditions: any[]) => any;
  /** Drizzle's `sql` tag, needed to verify foreign keys when it cannot be loaded automatically. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql?: any;
}

export interface DrizzleScopeConfig extends ScopeConfig {
  readonly drizzleOperators?: DrizzleOperators | false;
}

export interface ResolvedScopeConfig {
  readonly tenantField: string;
  readonly secondaryTenantField?: string;
  readonly actorField?: string;
  readonly actorScopedModels?: ReadonlySet<string>;
  readonly actorBypassRoles?: ReadonlySet<string>;
  readonly authorize?: (req: PolicyCheckContext) => boolean | Promise<boolean>;
  readonly scopedModels?: ReadonlySet<string>;
  readonly excludeModels?: ReadonlySet<string>;
  readonly relationMap: Readonly<Record<string, ResolvedRelationTarget>>;
  readonly schema?: SchemaInfo;
  readonly tenantRelation?: string | false;
  /** @internal Identity is missing: touching any scoped relation is a violation. */
  readonly missingContext?: boolean;
  /** @internal This config scopes by actor, so models without the actor column are skipped. */
  readonly actorPass?: boolean;
  readonly foreignKeyMap: Readonly<Record<string, ResolvedForeignKeyRule>>;
  readonly strictForeignKeys: boolean;
  readonly allowedScalarIdFields?: ReadonlySet<string>;
  readonly mode: ScopeMode;
  readonly modelModes: Readonly<Record<string, ScopeMode>>;
  readonly enforceOperations?: ReadonlySet<string>;
  readonly allowBypass: boolean;
  readonly allowedBypassActors?: ReadonlySet<string>;
  readonly uniqueStrategy: UniqueStrategy;
  readonly blockRawQueries: boolean;
  readonly maxDepth: number;
  readonly postgresRls?: {
    readonly settingName: string;
    readonly secondarySettingName?: string;
  };
  readonly onViolation?: (event: ViolationEvent) => void;
  readonly onBypass?: (meta: BypassMeta) => void;
}

export interface PrismaQueryHookParams {
  readonly model?: string;
  readonly operation: string;
  readonly args: Record<string, unknown>;
  readonly query: (args: Record<string, unknown>) => Promise<unknown>;
  /** @internal Present on real Prisma clients. */
  readonly __internalParams?: {
    readonly transaction?: { readonly kind?: string };
    readonly dataPath?: readonly string[];
  };
}

export interface PrismaLikeClient {
  $extends: (extension: Record<string, unknown>) => unknown;
  $executeRaw?: (...args: unknown[]) => unknown;
  $transaction?: {
    <T>(fn: (tx: PrismaLikeClient) => Promise<T>, options?: unknown): Promise<T>;
    (...args: unknown[]): Promise<unknown>;
  };
  [model: string]: unknown;
}

export interface DrizzleLikeDb {
  select?: (...args: unknown[]) => unknown;
  selectDistinct?: (...args: unknown[]) => unknown;
  insert?: (...args: unknown[]) => unknown;
  update?: (...args: unknown[]) => unknown;
  delete?: (...args: unknown[]) => unknown;
  execute?: (...args: unknown[]) => Promise<unknown>;
  transaction?: <T>(fn: (tx: DrizzleLikeDb) => Promise<T>, ...rest: unknown[]) => Promise<T>;
  query?: Record<string, unknown>;
  [key: string]: unknown;
}
