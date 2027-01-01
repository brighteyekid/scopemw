# scopemw — Technical Documentation (`DOCUMENT.md`)

**Package:** `scopemw` (`v0.2.0`) | **License:** MIT | **Runtime Dependencies:** `0` (`dependencies: {}`)
**Packed Tarball:** `29.2 KB` (`29,912 B`) | **Test Suite:** `282 / 282 PASS` (`28` suites) | **Audit:** `0` vulnerabilities

`scopemw` is a zero-dependency runtime multi-tenant isolation and BOLA/IDOR guard for Prisma, Drizzle ORM, and Node.js. It binds every database operation to an immutable `AsyncLocalStorage` tenant context, inspects query ASTs for cross-tenant spoofing, rewrites queries fail-closed before SQL execution, and provides opt-in intra-tenant RBAC/actor isolation, closed-world foreign-key protection, and PostgreSQL RLS transaction binding.

## Sub-Document Index

| # | Sub-Document | File | Scope |
| :--- | :--- | :--- | :--- |
| 01 | **Architecture & Async Context** | [`docs/subdocs/01-architecture-and-context.md`](./docs/subdocs/01-architecture-and-context.md) | `AsyncLocalStorage`, `withTenant`, `withScope`, `unsafeSwitchTenant`, validation, dual ESM/CJS single-store design |
| 02 | **Prisma Adapter & AST Guard** | [`docs/subdocs/02-prisma-adapter-and-ast-guard.md`](./docs/subdocs/02-prisma-adapter-and-ast-guard.md) | `scopePrisma`, AST spoof detection, schema-aware relations, `uniqueStrategy`, nested `include`/`select`, nested writes, `withPrismaRls` |
| 03 | **Drizzle Adapter & RLS** | [`docs/subdocs/03-drizzle-adapter-and-rls.md`](./docs/subdocs/03-drizzle-adapter-and-rls.md) | `createScopedDrizzle`, `createScopedDrizzleAsync`, SQL `WHERE` & join scoping, `db.query.*`, `onConflictDoUpdate`, `withDrizzleRls` |
| 04 | **RBAC, Actor Isolation & Foreign Keys** | [`docs/subdocs/04-rbac-actor-and-foreign-keys.md`](./docs/subdocs/04-rbac-actor-and-foreign-keys.md) | `actorField`, `createPolicyEvaluator()`, `authorize()`, `foreignKeyMap`, `strictForeignKeys`, `allowedScalarIdFields` |
| 05 | **HTTP Adapters, Rollout & Governance** | [`docs/subdocs/05-http-adapters-and-rollout.md`](./docs/subdocs/05-http-adapters-and-rollout.md) | Express, Fastify, Hono, Next.js Server Actions, `shadow` -> `enforceOperations` -> `modelModes` -> `enforce`, `unsafeBypass()` governance |
| 06 | **API Reference, Errors & Benchmarks** | [`docs/subdocs/06-api-reference-and-errors.md`](./docs/subdocs/06-api-reference-and-errors.md) | All 8 package entrypoints, full `ScopeConfig` table, 7 error classes, Security Scope & Trust Boundaries, benchmarks |

## Quick Architecture Summary

```text
HTTP Request (Express / Fastify / Hono / Next.js)
  -> [1] AsyncLocalStorage Context (Object.freeze({ tenantId, secondaryTenantId, actorId, roles }))
  -> [2] Effective Mode Resolution (enforceOperations > modelModes > global mode)
  -> [3] Policy Gate (createPolicyEvaluator / authorize -> PolicyDeniedError 403)
  -> [4] AST & Payload Guard (inspectWhereForSpoofing, foreignKeyMap, strictForeignKeys)
  -> [5] ORM Rewrite (Prisma $extends strict AND / Drizzle SQL WHERE + joins + db.query.*)
  -> [6] Post-Query & DB Defense (assertOwnership, withPrismaRls / withDrizzleRls)
```

## Verification Gate

```bash
npm run prepublishOnly       # typecheck + build (ESM/CJS) + 282 tests + bench + smoke-pack (<= 32,768 B) + example
npm run bench:compare        # 12 attacks on real Prisma + SQLite, hook latency
DATABASE_URL=postgres://... npm run test:integration   # includes the PostgreSQL RLS suite
npm audit --audit-level=high # 0 vulnerabilities
```
