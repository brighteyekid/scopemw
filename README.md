# scopemw

[![CI](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml/badge.svg)](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml) · [Live Docs & Attack Simulator](https://scopemw.vercel.app) · [npm](https://www.npmjs.com/package/scopemw)

Zero-dependency runtime multi-tenant isolation & BOLA/IDOR guard for Prisma, Drizzle, and Node.js.

Enforces fail-closed cross-tenant isolation (Tenant A vs. Tenant B) with built-in intra-tenant RBAC/actor isolation (`actorField`, `createPolicyEvaluator`, `authorize`), closed-world foreign-key protection (`foreignKeyMap`, `strictForeignKeys`), graduated rollout (`modelModes`, `enforceOperations`), and governed `unsafeBypass()` (`allowBypass`, `allowedBypassActors`).

`0 runtime deps` | `< 25 KB packed` | `~2.56 µs Prisma $extends hook (671 ns sync guard)` | `111 tests (19 suites)`

## Install

```bash
npm install scopemw
```

Requires Node.js `>= 18.18.0`. Ships dual ESM + CJS + `.d.ts` across 8 exports (`scopemw`, `/prisma`, `/drizzle`, `/http`, `/express`, `/fastify`, `/hono`, `/next`).

## Quickstart (Express + Prisma)

```ts
import { createPolicyEvaluator, expressScopeMiddleware, scopePrisma } from 'scopemw';

export const db = scopePrisma(prisma, {
  scopedModels: ['Invoice', 'Customer', 'Document'],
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
  allowBypass: false, // lock public API clients against unsafeBypass()
  mode: 'enforce',
});

app.use(expressScopeMiddleware({ resolveTenant: (req) => req.auth?.orgId }));
const invoices = await db.invoice.findMany({ where: { status: 'OPEN' } });
```

## Head-to-Head Security & Latency (`npm run bench:compare`)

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

## Drizzle ORM Isolation & PostgreSQL RLS

Auto-resolves `{ eq, and }` from the host app's `drizzle-orm` synchronously in Node.js (`createScopedDrizzle`) or asynchronously in ESM/Edge runtimes (`createScopedDrizzleAsync`) with `dependencies: {}`. Injects SQL-level tenant `WHERE` on `select`, joins (`innerJoin`/`leftJoin`/`rightJoin`/`fullJoin`/`crossJoin` with per-table `modelModes` + `authorize`), `db.query.*`, `update`, `delete`, `insert().onConflictDoUpdate()`, `.prepare()`, and `db.transaction()`. Pass `{ drizzleOperators: false }` to force fail-closed mode.

```ts
import { eq, sql } from 'drizzle-orm';
import { createScopedDrizzle, createScopedDrizzleAsync, withDrizzleRls, withTenant } from 'scopemw/drizzle';

const db = createScopedDrizzle(drizzleClient); // or await createScopedDrizzleAsync(drizzleClient)

await withTenant('org_acme', async () => {
  const rows = await db.select().from(invoicesTable);
  await db.insert(invoicesTable).values({ id: 'inv_1', amount: 500 });
  await db.update(invoicesTable).set({ amount: 600 }).where(eq(invoicesTable.id, 'inv_1'));
  await db.delete(invoicesTable); // scoped to active tenantId only
  await withDrizzleRls(db, async (tx) => tx.select().from(invoicesTable), { sqlTag: sql });
  return rows;
});
```

For Prisma PostgreSQL RLS, `withPrismaRls(db, async (tx) => tx.invoice.findMany())` binds `SELECT set_config(..., true)` to the transaction connection without self-blocking or firing `onBypass` (even when `allowBypass: false`).

## Graduated Rollout & Governed `unsafeBypass()`

1. **Day 1 (`shadow`):** Deploy `mode: 'shadow'` with `onViolation(ev)` for full root + nested stack traces without breaking legacy routes.
2. **Day 2 (`enforceOperations` + `modelModes`):** Immediately lock destructive operations (`enforceOperations: ['delete', 'deleteMany', 'updateMany']`) and promote critical tables (`modelModes: { Invoice: 'enforce' }`). Wrap intentional cross-tenant jobs in `unsafeBypass({ reason, actor }, fn)` (`allowedBypassActors` restricts which actors may bypass; `allowBypass: false` disables bypass on public API clients).
3. **Day 3 (`enforce`):** Flip global `mode: 'enforce'`.

## Framework Adapters

All adapters require `resolveTenant(req)` and fail closed (`401` / `MissingScopeContextError`):

- **Express:** `expressScopeMiddleware({ resolveTenant })` (`scopemw/express`)
- **Fastify:** `fastifyScopeHook({ resolveTenant })` (`scopemw/fastify`)
- **Hono:** `honoScopeMiddleware({ resolveTenant })` (`scopemw/hono`)
- **Next.js Server Actions:** `withTenantAction(resolveTenant, actionFn)` (`scopemw/next`)
- **Post-query / Redis cache guard:** `assertOwnership(rows, 'tenantId', tenantId)`

## Security Scope & Trust Boundaries

1. **Intra-tenant authorization:** Built-in `actorField` / `actorScopedModels` / `actorBypassRoles`, in-process `createPolicyEvaluator()` (`rolePermissions`, `roleInherits`, `modelRoles`), and sync/async `authorize()` (`PolicyDeniedError`) to plug in OPA, SpiceDB, or OpenFGA without bundling an external graph engine.
2. **Raw foreign-key scalars:** Guard declared FKs with `foreignKeyMap` (`mode: 'verify'` batched ownership check including `actorField` on Prisma, or `mode: 'reject'` zero-query block), or enable closed-world `strictForeignKeys: true` (with `allowedScalarIdFields`) to fail closed on undeclared `*Id`/`*_id` scalars. Pair with composite FKs or PostgreSQL RLS (`withPrismaRls` / `withDrizzleRls`).
3. **`shadow` mode & graduated rollout:** `shadow` mode is intentionally observe-only for zero-breakage Day-1 rollouts; enforce destructive ops immediately via `enforceOperations: ['delete', 'deleteMany', 'updateMany']` and high-value tables progressively via `modelModes`.
4. **Drizzle operators in Node.js vs. Edge/bundlers:** `createScopedDrizzle()` auto-resolves `{ eq, and }` synchronously in Node.js (`dependencies: {}`); `createScopedDrizzleAsync()` supports async `import('drizzle-orm')` for ESM/Edge runtimes, or pass `{ drizzleOperators: { eq, and } }` explicitly (`{ drizzleOperators: false }` forces fail-closed mode).
5. **Governed `unsafeBypass()`:** Requires non-empty `actor` and `>= 5`-char `reason`, emits SIEM audit events, and can be disabled on public API clients (`allowBypass: false`) or locked to `allowedBypassActors`.

## Verification & Benchmarks

Measured on Linux container (`Node v18.20.4`, 10,000 warmup / 100,000 measured; numbers vary by CPU/Node version):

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

## Security & License

See [SECURITY.md](./SECURITY.md). Licensed under MIT.
