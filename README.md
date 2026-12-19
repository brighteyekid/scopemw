# scopemw

[![CI](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml/badge.svg)](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/scopemw)](https://www.npmjs.com/package/scopemw) [![license](https://img.shields.io/npm/l/scopemw)](./LICENSE) · **[Live Docs & Attack Simulator](https://scopemw.vercel.app)**

**Zero-dependency runtime multi-tenant isolation & BOLA/IDOR guard for Prisma, Drizzle ORM, Express, Fastify, Hono, and Next.js.**

`0 runtime deps` · `< 25 KB packed` · `12/12 BOLA vectors blocked` · `111/111 tests (19 suites)` · `671 ns AST guard`

[![scopemw — Stop multi-tenant leaks before the query runs](https://scopemw.vercel.app/og-card.png)](https://scopemw.vercel.app)

## Why Manual `where: { tenantId }` & Naive Middleware Leak

Remembering `where: { tenantId }` or writing a 10-line Prisma `$extends` snippet blocks only **3/12** cross-tenant attack vectors:

```ts
// Vulnerable: OR precedence bypasses top-level tenant filters and leaks Tenant B rows
await db.invoice.findMany({
  where: { OR: [{ isPublic: true }, { id: "inv_victim_901" }] },
});

// With scopemw: wrapped in strict AND + spoof-checked before SQL execution
// where: { AND: [{ OR: [...] }, { tenantId: "org_attacker" }] }
```

`scopemw` binds every request to an immutable `AsyncLocalStorage` tenant context, inspects query ASTs & write payloads fail-closed, and stops `OR`/`NOT` smuggling, nested `connect()` attaches, relation filter oracles (`is`/`some`), raw SQL escapes, and unscoped Drizzle joins.

[![scopemw interactive attack simulator](https://scopemw.vercel.app/preview-simulator.png)](https://scopemw.vercel.app/#simulator)

## Install

```bash
npm install scopemw
```

Node `>= 18.18.0` · Dual ESM + CJS + `.d.ts` across 8 exports (`/prisma`, `/drizzle`, `/http`, `/express`, `/fastify`, `/hono`, `/next`).

## 30-Second Quickstart (Prisma + Express)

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

## Head-to-Head Security Matrix (`npm run bench:compare`)

| # | Cross-Tenant Vector | Unprotected | Naive `$extends` | `scopemw` (enforce) | `scopemw` (shadow) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | Missing `where` on `findMany()` | LEAKED | BLOCKED | BLOCKED | LEAKED |
| 2 | `OR` clause smuggling (`isPublic: true`) | LEAKED | BLOCKED | BLOCKED | LEAKED |
| 3 | Explicit spoof (`tenantId: "org_victim"`) | LEAKED | LEAKED | BLOCKED | LOGGED |
| 4 | `NOT` bypass (`NOT: { tenantId: "org_a" }`) | LEAKED | LEAKED | BLOCKED | LOGGED |
| 5 | Nested to-many `include: { invoices: true }` | LEAKED | LEAKED | BLOCKED | LEAKED |
| 6 | `findUnique` IDOR + `select` omitting `tenantId` | LEAKED | CRASHED | BLOCKED | LOGGED |
| 7 | Cross-tenant `update` / `delete` IDOR | LEAKED | BLOCKED | BLOCKED | LEAKED |
| 8 | Atomic `{ set }` tenant reassignment | LEAKED | LEAKED | BLOCKED | LOGGED |
| 9 | Cross-tenant `create` data spoofing | LEAKED | LEAKED | BLOCKED | LOGGED |
| 10 | Missing `AsyncLocalStorage` context | LEAKED | LEAKED | BLOCKED | LOGGED |
| 11 | Raw SQL smuggling (`$queryRawUnsafe`) | LEAKED | LEAKED | BLOCKED | LOGGED |
| 12 | Nested to-one `select` omitting `tenantId` | LEAKED | LEAKED | BLOCKED | LOGGED |
| **Total** | **Blocked / 12** | **0/12** | **3/12** | **12/12** | **Telemetry** |

## Drizzle ORM & PostgreSQL Row-Level Security (RLS)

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

For Prisma PostgreSQL RLS, `withPrismaRls(db, async (tx) => tx.invoice.findMany())` binds `SELECT set_config(..., true)` to the transaction without self-blocking or firing `onBypass` (even with `allowBypass: false`).

## 3-Day Zero-Downtime Rollout

1. **Day 1 (`shadow`):** Deploy `mode: 'shadow'` with `onViolation(ev)` for stack traces without breaking legacy routes.
2. **Day 2 (`enforceOperations` + `modelModes`):** Lock destructive ops (`enforceOperations: ['delete', 'deleteMany', 'updateMany']`), enforce critical tables, and gate admin jobs via `unsafeBypass({ reason, actor }, fn)`.
3. **Day 3 (`enforce`):** Flip global `mode: 'enforce'`.

## Framework Adapters (Express, Fastify, Hono, Next.js)

- **Express:** `expressScopeMiddleware({ resolveTenant })` (`scopemw/express`)
- **Fastify:** `fastifyScopeHook({ resolveTenant })` (`scopemw/fastify`)
- **Hono:** `honoScopeMiddleware({ resolveTenant })` (`scopemw/hono`)
- **Next.js Server Actions:** `withTenantAction(resolveTenant, actionFn)` (`scopemw/next`)
- **Cache / post-query guard:** `assertOwnership(rows, 'tenantId', tenantId)`

## Security Scope & Trust Boundaries

1. **Intra-tenant authorization:** `actorField` / `actorScopedModels` / `actorBypassRoles`, `createPolicyEvaluator()` (`rolePermissions`, `roleInherits`, `modelRoles`), and sync/async `authorize()` (`PolicyDeniedError`, `403`) connect to OPA/SpiceDB/OpenFGA without bundling an external engine.
2. **Raw foreign-key scalars:** Use `foreignKeyMap` (`verify` or `reject`) or `strictForeignKeys: true` (`allowedScalarIdFields`) alongside composite FKs or PostgreSQL RLS.
3. **Graduated `shadow` mode:** Observe-only until paired with `enforceOperations` and `modelModes`.
4. **Drizzle operators:** Auto-resolved in Node; use `createScopedDrizzleAsync()` in Edge/ESM or pass `{ drizzleOperators: false }` for fail-closed mode.
5. **Governed `unsafeBypass()`:** Requires `actor` + `>= 5`-char `reason`, emits SIEM hooks, and can be disabled (`allowBypass: false`) or locked to `allowedBypassActors`.

## Verification & Benchmarks

Measured on Linux (`Node v18.20.4`, 10k warmup / 100k measured):

```bash
npm audit --audit-level=high # 0 vulnerabilities
npm run prepublishOnly       # typecheck + build + 111 tests + bench + smoke-pack
npm run bench:compare        # 12/12 security matrix + hot-path latency
npx tsx examples/demo.ts     # live terminal BOLA/IDOR demo
```

![scopemw live terminal attack demo](https://scopemw.vercel.app/preview-terminal.png)

## Docs & Security

- **[Interactive Attack Simulator & Docs](https://scopemw.vercel.app)** · **[Technical Manual](./DOCUMENT.md)** · **[Security Policy](./SECURITY.md)** · **[MIT License](./LICENSE)**
