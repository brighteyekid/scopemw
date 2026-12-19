# 06 — API Reference, Error Taxonomy & Benchmarks

[Back to Master Index](../../DOCUMENT.md)

## Package Entrypoints (8 Dual ESM + CJS Exports)

| Import Path | Primary Exports |
| :--- | :--- |
| `scopemw` | All public context, guard, error, Prisma, Drizzle, and HTTP exports (`0` internal RLS helpers leaked) |
| `scopemw/prisma` | `scopePrisma`, `createPrismaScopeExtension`, `withPrismaRls`, `withTenant`, `withScope`, `unsafeBypass`, `getScopeContext`, `requireTenantId` |
| `scopemw/drizzle` | `createScopedDrizzle`, `createScopedDrizzleAsync`, `withDrizzleRls`, `withTenant`, `withScope`, `unsafeBypass`, `getScopeContext`, `requireTenantId` |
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
| `scopedModels` / `excludeModels` | `string[] \| Set` | all models | Case-insensitive allowlist/denylist (conflicts throw) |
| `relationMap` | `Record<string, RelationTarget>` | `{}` | Maps relation keys to target models (`kind: 'one' \| 'many'`) |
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
| `PolicyDeniedError` | `POLICY_DENIED` | `403` | `authorize` / `createPolicyEvaluator` returned `false` |
| `RawQueryBlockedError` | `RAW_QUERY_BLOCKED` | `403` | Raw SQL execution or Drizzle mutation without SQL operators |
| `OwnershipMismatchError` | `OWNERSHIP_MISMATCH` | `403` | Post-query or cache row belongs to another tenant or omits `tenantField` |
| `BypassAuditError` | `BYPASS_AUDIT_INVALID` | `500` | Invalid `unsafeBypass()` reason/actor, `allowBypass: false`, or disallowed actor |

## Verified R8 Release Telemetry

Measured on Node `v18.20.4` (10,000 warmup / 100,000 measured):

- **Tests:** `111 / 111 PASS` (`19` suites, `0` failures)
- **Packed Tarball:** `25,366 bytes` (`24.8 KB`, budget `<= 25,600 B`), `dependencies: {}`
- **Security Matrix (`npm run bench:compare`):** `12 / 12` vectors blocked (`0/12` unprotected, `3/12` naive `$extends`)
- **Microbenchmarks (`npm run bench`):**
  - `AsyncLocalStorage` lookup: `5 ns` median (`p95: 66 ns`, `p99: 69 ns`)
  - `spoof-inspect + wrapWhereStrict` (4-key `OR`): `671 ns` median (`p95: 870 ns`, `p99: 1,798 ns`)
  - Prisma `$extends` hook pass-through: `2,555 ns` median (`p95: 3,744 ns`, `p99: 5,684 ns`)
- **Security Audit:** `npm audit --audit-level=high` -> `0` vulnerabilities
