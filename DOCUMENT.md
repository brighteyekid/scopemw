# scopemw — Technical Documentation (`DOCUMENT.md`)

**Package:** `scopemw` (`v0.1.0`) | **License:** MIT | **Runtime Dependencies:** `0` (`dependencies: {}`)
**Packed Tarball:** `24.8 KB` (`25,346 B`) | **Test Suite:** `111 / 111 PASS` (`19` suites) | **Audit:** `0` vulnerabilities

`scopemw` is a zero-dependency runtime multi-tenant isolation and BOLA/IDOR guard for Prisma, Drizzle ORM, and Node.js. It binds every database operation to an immutable `AsyncLocalStorage` tenant context, inspects query ASTs for cross-tenant spoofing, rewrites queries fail-closed before SQL execution, and provides opt-in intra-tenant RBAC/actor isolation, closed-world foreign-key protection, and PostgreSQL RLS transaction binding.

## Sub-Document Index

| # | Sub-Document | File | Scope |
| :--- | :--- | :--- | :--- |
| 01 | **Architecture & Async Context** | [`docs/subdocs/01-architecture-and-context.md`](./docs/subdocs/01-architecture-and-context.md) | `AsyncLocalStorage`, `withTenant`, `withScope`, `enterScope`, validation, dual ESM/CJS single-store design |
| 02 | **Prisma Adapter & AST Guard** | [`docs/subdocs/02-prisma-adapter-and-ast-guard.md`](./docs/subdocs/02-prisma-adapter-and-ast-guard.md) | `scopePrisma`, AST spoof detection, `uniqueStrategy`, nested `include`/`select`, nested writes, `withPrismaRls` |
| 03 | **Drizzle Adapter & RLS** | [`docs/subdocs/03-drizzle-adapter-and-rls.md`](./docs/subdocs/03-drizzle-adapter-and-rls.md) | `createScopedDrizzle`, `createScopedDrizzleAsync`, SQL `WHERE` & join scoping, `db.query.*`, `onConflictDoUpdate`, `withDrizzleRls` |
| 04 | **RBAC, Actor Isolation & Foreign Keys** | [`docs/subdocs/04-rbac-actor-and-foreign-keys.md`](./docs/subdocs/04-rbac-actor-and-foreign-keys.md) | `actorField`, `createPolicyEvaluator()`, `authorize()`, `foreignKeyMap`, `strictForeignKeys`, `allowedScalarIdFields` |
| 05 | **HTTP Adapters, Rollout & Governance** | [`docs/subdocs/05-http-adapters-and-rollout.md`](./docs/subdocs/05-http-adapters-and-rollout.md) | Express, Fastify, Hono, Next.js Server Actions, `shadow` -> `enforceOperations` -> `modelModes` -> `enforce`, `unsafeBypass()` governance |
| 06 | **API Reference, Errors & Benchmarks** | [`docs/subdocs/06-api-reference-and-errors.md`](./docs/subdocs/06-api-reference-and-errors.md) | All 8 package entrypoints, full `ScopeConfig` table, 6 error classes, Security Scope & Trust Boundaries, R8 benchmarks |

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
npm run prepublishOnly       # typecheck + build (ESM/CJS) + 111 tests + bench + smoke-pack (<= 25,600 B)
npm run bench:compare        # 12/12 BOLA/IDOR attack-defense matrix + hot-path latency
npm audit --audit-level=high # 0 vulnerabilities
```
