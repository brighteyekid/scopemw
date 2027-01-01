# scopemw

[![CI](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml/badge.svg)](https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/scopemw)](https://www.npmjs.com/package/scopemw) [![license](https://img.shields.io/npm/l/scopemw)](https://github.com/brighteyekid/scopemw/blob/main/LICENSE)

**Tenant isolation for Prisma and Drizzle that fails closed.** Set the tenant once per request; every query after that is filtered, checked or rejected before it reaches the database. Adapters for Express, Fastify, Hono and Next.js. No runtime dependencies.

[![scopemw: stop multi-tenant leaks before the query runs](https://scopemw.vercel.app/og-card.png)](https://scopemw.vercel.app)

## Five-minute quickstart

```bash
npm install scopemw
```

Needs Node 18.18 or newer, with Prisma 5.5 to 7, or Drizzle 0.31 or newer.

**1. Wrap your client.** List the models that carry a `tenantId` column.

```ts
// db.ts
import { PrismaClient } from '@prisma/client';
import { scopePrisma } from 'scopemw/prisma';

export const db = scopePrisma(new PrismaClient(), {
  scopedModels: ['Invoice', 'Customer'],
});
```

```ts
// or, with Drizzle: list the tables that have no tenant column
import { createScopedDrizzle } from 'scopemw/drizzle';

export const db = createScopedDrizzle(drizzle(pool), { excludeModels: ['plans'] });
```

**2. Set the tenant from your verified session.** Never read it from a header the client controls.

```ts
import express from 'express';
import { expressScopeMiddleware } from 'scopemw/express';

const app = express();
app.use(authenticate); // your auth: sets req.auth from a session or JWT
app.use(expressScopeMiddleware({ resolveTenant: (req) => req.auth?.orgId }));
```

**3. Write queries as usual.**

```ts
app.get('/invoices/:id', async (req, res) => {
  // Another tenant's id returns null. Without a tenant this throws.
  const invoice = await db.invoice.findUnique({ where: { id: req.params.id } });
  invoice ? res.json(invoice) : res.sendStatus(404);
});
```

**4. Give background jobs a tenant too.**

```ts
import { withTenant } from 'scopemw';

await withTenant(job.orgId, () => db.invoice.updateMany({ data: { status: 'SENT' } }));
```

A complete app you can run is in [`examples/hono-drizzle`](https://github.com/brighteyekid/scopemw/tree/main/examples/hono-drizzle). CI installs the packed tarball into it and attacks it over HTTP.

## What it stops

`npm run bench:compare` runs twelve attacks against a real Prisma Client and SQLite database. "Naive" is the usual snippet that merges `tenantId` into `where`.

| # | Attack | Plain Prisma | Naive `$extends` | `scopemw` |
| ---: | :--- | :--- | :--- | :--- |
| 1 | Missing `where` on `findMany()` | LEAKED | BLOCKED | BLOCKED |
| 2 | `OR` clause smuggling | LEAKED | BLOCKED | BLOCKED |
| 3 | Explicit spoof (`tenantId: "victim"`) | LEAKED | BLOCKED | BLOCKED |
| 4 | `NOT: { tenantId: "attacker" }` | LEAKED | BLOCKED | BLOCKED |
| 5 | Nested to-many `include` | LEAKED | LEAKED | BLOCKED |
| 6 | `findUnique` by a foreign ID | LEAKED | BLOCKED | BLOCKED |
| 7 | `update` by a foreign ID | LEAKED | BLOCKED | BLOCKED |
| 8 | Tenant reassignment (`{ set }`) | LEAKED | LEAKED | BLOCKED |
| 9 | `create` with a foreign `tenantId` | LEAKED | LEAKED | BLOCKED |
| 10 | No tenant context (background job) | LEAKED | LEAKED | BLOCKED |
| 11 | Raw SQL (`$queryRawUnsafe`) | LEAKED | LEAKED | BLOCKED |
| 12 | Nested to-one without `tenantId` (corrupt FK) | LEAKED | LEAKED | BLOCKED |
| | **Blocked** | **0/12** | **6/12** | **12/12** |

The test suite goes further: getters and proxies, filter and cursor oracles, nested writes at any depth, `_count`, fluent calls, and for Drizzle joins, CTEs, unions, subqueries, `db.query`, prepared statements and raw SQL fragments.

## PostgreSQL row-level security

Add RLS as a second layer that holds even if application code is wrong. The tenant is a bound parameter of `set_config(..., true)` inside a transaction, so nothing stays on a pooled connection.

```ts
import { withPrismaRls } from 'scopemw/prisma';
import { withDrizzleRls } from 'scopemw/drizzle';

await withTenant('org_acme', () => withPrismaRls(prisma, (tx) => tx.invoice.findMany()));
await withTenant('org_acme', () => withDrizzleRls(db, (tx) => tx.select().from(invoices)));
```

```sql
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoices
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
```

Connect as a role that is neither superuser nor `BYPASSRLS`. Those roles ignore every policy.

## Rolling out on an existing app

1. Start with `mode: 'shadow'` and an `onViolation` callback. Queries are not changed. Spoofs, raw SQL, missing context and foreign rows that come back are reported.
2. Enforce the dangerous parts first: `enforceOperations: ['delete', 'deleteMany', 'updateMany']` and `modelModes: { Invoice: 'enforce' }`.
3. Switch to `mode: 'enforce'`.

Admin work goes through `unsafeBypass({ reason, actor }, fn)`, which is audited and can be turned off per client with `allowBypass: false`. Moving to another tenant inside a request needs `unsafeSwitchTenant({ reason, actor }, tenantId, fn)`; a plain nested `withTenant` for a different tenant throws.

## Know the limits

- **Raw foreign keys are not checked by default.** `create({ data: { customerId: 'id-from-another-tenant' } })` is accepted unless you set `foreignKeyMap` or `strictForeignKeys`. Reads through such a key are still blocked. Composite foreign keys on `(id, tenantId)` fix this in the database, and also stop a nested `set` from detaching a foreign row that was attached this way.
- **Some Prisma calls are rejected because they cannot be made safe:** nested `upsert` on a to-one relation to a scoped model, and creating or connecting rows from the tenant side (`tenant.update({ data: { projects: ... } })`).
- **Prisma 7 no longer exposes foreign keys or relation kinds,** so spell out `_count: { select }`, declare to-one relations in `relationMap` and, if `tenantId` is itself a relation, set `tenantRelation`. Prisma 8 is not supported.
- **Drizzle `sql` fragments** are checked for subqueries, comments and unbalanced text. That catches mistakes. It is not a sandbox for SQL written by an attacker.
- **Shadow mode** can only report a foreign row if the query returned its tenant column.

## Cost

About 4 to 5 µs per query for the full Prisma guard (median, Node 22), against hundreds of microseconds for a typical database round trip. The packed size is about 30 KB. Measure it yourself with `npm run bench`.

## Documentation

- [Documentation site and attack simulator](https://scopemw.vercel.app)
- [Technical manual](https://github.com/brighteyekid/scopemw/blob/main/DOCUMENT.md): all options, errors, RBAC and per-user scoping
- [Changelog](https://github.com/brighteyekid/scopemw/blob/main/CHANGELOG.md)
- [Security policy](https://github.com/brighteyekid/scopemw/blob/main/SECURITY.md): please report bypasses privately

MIT
