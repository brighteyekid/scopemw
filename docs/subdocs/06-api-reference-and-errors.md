# 06 — API Reference, Error Taxonomy & Benchmarks

[Back to Master Index](../../DOCUMENT.md)

## Package Entrypoints (8 Dual ESM + CJS Exports)

| Import Path | Primary Exports |
| :--- | :--- |
| `scopemw` | All public context, guard, error, Prisma, Drizzle, and HTTP exports (internal helpers are not exported) |
| `scopemw/prisma` | `scopePrisma`, `createPrismaScopeExtension`, `withPrismaRls`, `withTenant`, `withScope`, `unsafeBypass`, `unsafeSwitchTenant`, `getScopeContext`, `requireTenantId` |
| `scopemw/drizzle` | `createScopedDrizzle`, `createScopedDrizzleAsync`, `withDrizzleRls`, `withTenant`, `withScope`, `unsafeBypass`, `unsafeSwitchTenant`, `getScopeContext`, `requireTenantId` |
| `scopemw/http` | `expressScopeMiddleware`, `fastifyScopeHook`, `honoScopeMiddleware`, `withTenantAction` + context helpers |
| `scopemw/express` | `expressScopeMiddleware` |
| `scopemw/fastify` | `fastifyScopeHook` |
| `scopemw/hono` | `honoScopeMiddleware` |
| `scopemw/next` | `withTenantAction` |

## `ScopeConfig` Reference

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `tenantField` | `string` | `'tenantId'` | Primary tenant column name |
| `secondaryTenantField` | `string` | `undefined` | Optional second-level isolation column (e.g. `workspaceId`) |
| `actorField` | `string` | `undefined` | Optional intra-tenant owner column (e.g. `userId`) |
| `actorScopedModels` | `string[] \| Set` | `undefined` | Restricts `actorField` enforcement to listed models |
| `actorBypassRoles` | `string[] \| Set` | `undefined` | Roles allowed to bypass `actorField` scoping |
| `authorize` | `(req) => boolean \| Promise<boolean>` | `undefined` | Policy hook (`createPolicyEvaluator` or custom) |
| `scopedModels` / `excludeModels` | `string[] \| Set` | all models | Case-insensitive allowlist/denylist (conflicts throw). A Drizzle table that has the tenant column is scoped even if `scopedModels` omits it |
| `relationMap` | `Record<string, RelationTarget>` | from the Prisma schema | Relations to add when they cannot be detected (`kind: 'one' \| 'many'`) |
| `tenantRelation` | `string \| false` | detected on Prisma 5/6 | Relation field backed by `tenantField`, e.g. `organization` for `orgId` |
| `foreignKeyMap` | `Record<string, ForeignKeyRule>` | `{}` | Raw FK verification (`mode: 'verify' \| 'reject'`, `targetField`) |
| `strictForeignKeys` | `boolean` | `false` | Fail closed on undeclared `*Id` / `*_id` write scalars |
| `allowedScalarIdFields` | `string[] \| Set` | `undefined` | Allowlist for non-tenant `*Id` / `*_id` fields under strict mode |
| `mode` | `'enforce' \| 'shadow'` | `'enforce'` | Global enforcement mode |
| `modelModes` | `Record<string, ScopeMode>` | `{}` | Per-model mode overrides |
| `enforceOperations` | `string[] \| Set` | `undefined` | Operations forced to `'enforce'` even under `'shadow'` |
| `allowBypass` | `boolean` | `true` | Set `false` to disable `unsafeBypass()` on a client |
| `allowedBypassActors` | `string[] \| Set` | `undefined` | Case-insensitive allowlist of `unsafeBypass()` actors |
| `uniqueStrategy` | `'downgrade' \| 'post-check' \| 'strict'` | `'downgrade'` | Strategy for Prisma `findUnique` / `findUniqueOrThrow` |
| `blockRawQueries` | `boolean` | `true` | Blocks raw SQL methods outside `unsafeBypass()` |
| `maxDepth` | `number` | `12` | AST recursion depth limit (fails closed if exceeded) |
| `onViolation` / `onBypass` | callbacks | `undefined` | SIEM / structured telemetry hooks |

## Error Taxonomy

| Error Class | `code` | `httpStatus` | Trigger |
| :--- | :--- | :---: | :--- |
| `MissingScopeContextError` | `MISSING_CONTEXT` | `500` | Query executed without tenant/secondary/actor context or invalid context fields (HTTP adapters return `401` on missing `resolveTenant`) |
| `CrossTenantSpoofError` | `CROSS_TENANT_SPOOF` | `403` | Spoofed tenant/actor filter, forbidden operator, depth overflow, or raw FK violation |
| `ScopeReentryError` | `SCOPE_REENTRY` | `500` | A nested scope tried to change the active tenant without `unsafeSwitchTenant()` |
| `PolicyDeniedError` | `POLICY_DENIED` | `403` | `authorize` / `createPolicyEvaluator` returned `false` |
| `RawQueryBlockedError` | `RAW_QUERY_BLOCKED` | `403` | Raw SQL execution or Drizzle mutation without SQL operators |
| `OwnershipMismatchError` | `OWNERSHIP_MISMATCH` | `403` | Post-query or cache row belongs to another tenant or omits `tenantField` |
| `BypassAuditError` | `BYPASS_AUDIT_INVALID` | `500` | Invalid `unsafeBypass()` reason/actor, `allowBypass: false`, or disallowed actor |

## Measurements

Measured on Node `v22.23.4`, Linux x64 (10,000 warmup / 100,000 measured):

- **Tests:** `282 / 282 PASS` (`28` suites) on Node 22 with PostgreSQL 16, including a 500-case seeded fuzzer
- **Packed tarball:** `29,912 bytes` (`29.2 KB`, limit `32,768 B`), no runtime dependencies
- **Attack matrix (`npm run bench:compare`, real Prisma + SQLite):** `12 / 12` blocked (`0/12` plain Prisma, `6/12` naive `$extends`)
- **Microbenchmarks (`npm run bench`):**
  - `AsyncLocalStorage` lookup: `10 ns` median (`p95: 15 ns`, `p99: 73 ns`)
  - `spoof-inspect + wrapWhereStrict` (4-key `OR`): `720 ns` median (`p95: 971 ns`, `p99: 2,611 ns`)
  - Full Prisma hook: `3,981 ns` median (`p95: 6,224 ns`, `p99: 9,050 ns`)
- **`npm audit --audit-level=high`:** `0` vulnerabilities

The full hook was about 2.5 µs in 0.1.0. Most of the difference is the one-time copy of the query arguments.
