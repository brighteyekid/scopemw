# scopemw

[![CI](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml/badge.svg)](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/scopemw)](https://www.npmjs.com/package/scopemw) [![license](https://img.shields.io/npm/l/scopemw)](./LICENSE) · **[Live Docs & Attack Simulator](https://scopemw.vercel.app)**

**Zero-dependency runtime multi-tenant isolation & BOLA/IDOR guard for Prisma, Drizzle, and Node.js.**

`0 runtime deps` · `< 25 KB packed` · `12/12 BOLA vectors blocked` · `111/111 tests (19 suites)` · `671 ns AST guard`


## Why `scopemw`? (The Leak Everyone Ships)

Manually adding `where: { tenantId }` or writing a simple Prisma `$extends` middleware silently fails on real queries:

```ts
// Vulnerable: OR precedence bypasses top-level tenant filters and leaks Tenant B rows
await db.invoice.findMany({
  where: { OR: [{ isPublic: true }, { id: "inv_victim_901" }] },
});

// With scopemw: wrapped in strict AND + spoof-checked before reaching SQL
// where: { AND: [{ OR: [...] }, { tenantId: "org_attacker" }] }
```

`scopemw` binds every request to an immutable `AsyncLocalStorage` tenant context, inspects query ASTs & write payloads fail-closed before execution, and blocks `OR`/`NOT` smuggling, nested `connect()` attaches, relation filter oracles (`is`/`some`), raw SQL escapes, and unscoped Drizzle joins.

## Install

```bash
npm install scopemw
```

Node `>= 18.18.0` · Dual ESM + CJS + `.d.ts` across 8 exports (`/prisma`, `/drizzle`, `/http`, `/express`, `/fastify`, `/hono`, `/next`).

## 30-Second Quickstart (Express + Prisma)

```ts
import { expressScopeMiddleware, scopePrisma } from 'scopemw';

export const db = scopePrisma(prisma, {
  scopedModels: ['Invoice', 'Customer', 'Document'],
  relationMap: { invoices: 'Invoice', customer: { model: 'Customer', kind: 'one' } },
  mode: 'enforce',
});

app.use(expressScopeMiddleware({ resolveTenant: (req) => req.auth?.orgId }));
const invoices = await db.invoice.findMany({ where: { status: 'OPEN' } });
```

<details>
<summary>Full defense-in-depth config (RBAC, actor isolation, strict FKs &amp; bypass lock)</summary>

```ts
import { createPolicyEvaluator, scopePrisma } from 'scopemw';

export const db = scopePrisma(prisma, {
  scopedModels: ['Invoice', 'Customer', 'PrivateNote', 'Billing'],
  relationMap: { invoices: 'Invoice', customer: { model: 'Customer', kind: 'one' } },
  foreignKeyMap: { customerId: { model: 'Customer', mode: 'verify' } },
  strictForeignKeys: true,
  allowedScalarIdFields: ['stripePriceId'],
  actorField: 'userId',
  actorScopedModels: ['PrivateNote'],
  actorBypassRoles: ['admin'],
  authorize: createPolicyEvaluator({
    rolePermissions: { viewer: ['findMany', 'findFirst', 'select'], editor: ['create', 'update'], admin: ['*'] },
    roleInherits: { admin: ['editor'], editor: ['viewer'] },
    modelRoles: { Billing: ['admin', 'finance'] },
  }),
  allowBypass: false,
  mode: 'enforce',
});
```

</details>

## Head-to-Head Security (`npm run bench:compare`)

| # | Cross-Tenant Vector | Unprotected | Naive `$extends` | `scopemw` (enforce) | `scopemw` (shadow) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Missing `where` on `findMany()` | LEAKED | BLOCKED | BLOCKED | LEAKED |
| 2 | `OR` clause smuggling (`isPublic: true`) | LEAKED | BLOCKED | BLOCKED | LEAKED |
| 3 | Explicit cross-tenant spoof (`tenantId: "org_victim"`) | LEAKED | LEAKED | BLOCKED | LOGGED |
| 4 | `NOT` negation bypass (`NOT: { tenantId: "org_attacker" }`) | LEAKED | LEAKED | BLOCKED | LOGGED |
| 5 | Nested to-many `include: { invoices: true }` | LEAKED | LEAKED | BLOCKED | LEAKED |
| 6 | `findUnique` IDOR + `select` omitting `tenantId` | LEAKED | CRASHED | BLOCKED | LOGGED |
| 7 | Cross-tenant `update` / `delete` IDOR | LEAKED | BLOCKED | BLOCKED | LEAKED |
| 8 | Atomic `{ set }` tenant reassignment in `update` | LEAKED | LEAKED | BLOCKED | LOGGED |
| 9 | Cross-tenant `create` data spoofing | LEAKED | LEAKED | BLOCKED | LOGGED |
| 10 | Missing `AsyncLocalStorage` context | LEAKED | LEAKED | BLOCKED | LOGGED |
| 11 | Raw SQL smuggling (`$queryRawUnsafe`) | LEAKED | LEAKED | BLOCKED | LOGGED |
| 12 | Nested to-one `select` omitting `tenantId` | LEAKED | LEAKED | BLOCKED | LOGGED |
| **Total** | **Blocked / 12** | **0/12** | **3/12** | **12/12** | **Telemetry** |

## Drizzle ORM & PostgreSQL RLS

Auto-resolves `{ eq, and }` in Node (`createScopedDrizzle`) or Edge/ESM (`createScopedDrizzleAsync`). Scopes `select`, joins (`inner`/`left`/`right`/`full`/`cross` + `modelModes`/`authorize`), `db.query.*`, `update`, `delete`, `onConflictDoUpdate`, `.prepare()`, and `transaction()`.

```ts
import { eq, sql } from 'drizzle-orm';
import { createScopedDrizzle, withDrizzleRls, withTenant } from 'scopemw/drizzle';

const db = createScopedDrizzle(drizzleClient);

await withTenant('org_acme', async () => {
  const rows = await db.select().from(invoicesTable);
  await db.update(invoicesTable).set({ amount: 600 }).where(eq(invoicesTable.id, 'inv_1'));
  await withDrizzleRls(db, async (tx) => tx.select().from(invoicesTable), { sqlTag: sql });
  return rows;
});
```

For Prisma PostgreSQL RLS, `withPrismaRls(db, async (tx) => tx.invoice.findMany())` binds `SELECT set_config(..., true)` to the transaction without self-blocking or firing `onBypass` (even when `allowBypass: false`).

## 3-Day Zero-Downtime Rollout

1. **Day 1 (`shadow`):** Deploy `mode: 'shadow'` with `onViolation(ev)` for full stack traces without breaking legacy routes.
2. **Day 2 (`enforceOperations` + `modelModes`):** Lock destructive ops (`enforceOperations: ['delete', 'deleteMany', 'updateMany']`), enforce critical tables (`modelModes: { Invoice: 'enforce' }`), and gate intentional cross-tenant jobs in `unsafeBypass({ reason, actor }, fn)`.
3. **Day 3 (`enforce`):** Flip global `mode: 'enforce'`.

## Framework Adapters

- **Express:** `expressScopeMiddleware({ resolveTenant })` (`scopemw/express`)
- **Fastify:** `fastifyScopeHook({ resolveTenant })` (`scopemw/fastify`)
- **Hono:** `honoScopeMiddleware({ resolveTenant })` (`scopemw/hono`)
- **Next.js Server Actions:** `withTenantAction(resolveTenant, actionFn)` (`scopemw/next`)
- **Post-query / Redis cache guard:** `assertOwnership(rows, 'tenantId', tenantId)`

## Security Scope & Trust Boundaries

1. **Intra-tenant authorization:** Built-in `actorField` / `actorScopedModels` / `actorBypassRoles`, `createPolicyEvaluator()` (`rolePermissions`, `roleInherits`, `modelRoles`), and sync/async `authorize()` (`PolicyDeniedError`, `403`) integrate with OPA/SpiceDB/OpenFGA without bundling an external engine.
2. **Raw foreign-key scalars:** Use `foreignKeyMap` (`mode: 'verify'` batched ownership check or `mode: 'reject'` zero-query block) or `strictForeignKeys: true` (with `allowedScalarIdFields`) alongside composite FKs or PostgreSQL RLS (`withPrismaRls` / `withDrizzleRls`).
3. **Graduated `shadow` mode:** `shadow` is intentionally observe-only; pair with `enforceOperations` and `modelModes` during rollout.
4. **Drizzle operators:** `createScopedDrizzle()` auto-resolves `{ eq, and }` in Node.js; use `createScopedDrizzleAsync()` in ESM/Edge or pass `{ drizzleOperators: false }` for fail-closed mode.
5. **Governed `unsafeBypass()`:** Requires `actor` + `>= 5`-char `reason`, emits SIEM hooks, and can be disabled (`allowBypass: false`) or locked to `allowedBypassActors`.

## Verification & Benchmarks

Measured on Linux (`Node v18.20.4`, 10k warmup / 100k measured):

```bash
npm audit --audit-level=high # 0 vulnerabilities
npm run prepublishOnly       # typecheck + build + 111 tests + bench + ESM/CJS smoke-pack
npm run bench:compare        # 12/12 security matrix + hot-path latency comparison
npx tsx examples/demo.ts     # live terminal cross-tenant attack demo
```

```text
Benchmark                                          median        p95        p99  status
--------------------------------------------------------------------------------------
AsyncLocalStorage lookup                             5 ns      66 ns      69 ns  PASS
spoof-inspect + wrapWhereStrict (4-key OR)         671 ns     870 ns    1798 ns  PASS
Prisma $extends hook pass-through                 2555 ns    3744 ns    5684 ns  PASS
```

## Documentation & Security

- **[Interactive Attack Simulator & Full Docs](https://scopemw.vercel.app)**
- **[Technical Documentation Index](./DOCUMENT.md)** (architecture, Prisma/Drizzle internals, RBAC/FKs, API & error reference)
- **[Security Policy](./SECURITY.md)** · **[MIT License](./LICENSE)**
