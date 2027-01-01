---
title: Getting started
description: Wrap your client, set the tenant from your session, and write queries as usual.
---

## Install

```bash
npm install scopemw
```

You need Node.js 18.18 or later, and Prisma 5.5 to 7 or Drizzle 0.31 or later.

## 1. Wrap your client

With Prisma, list the models that carry a `tenantId` column:

```ts
// db.ts
import { PrismaClient } from '@prisma/client';
import { scopePrisma } from 'scopemw/prisma';

export const db = scopePrisma(new PrismaClient(), {
  scopedModels: ['Invoice', 'Customer'],
});
```

With Drizzle, every table is scoped. List the ones that are shared by all tenants:

```ts
// db.ts
import { drizzle } from 'drizzle-orm/node-postgres';
import { createScopedDrizzle } from 'scopemw/drizzle';

export const db = createScopedDrizzle(drizzle(pool), { excludeModels: ['plans'] });
```

If your column has another name, set `tenantField`, for example `tenantField: 'orgId'`. Use the name from your Prisma model or Drizzle table, not the database column.

## 2. Set the tenant

Read it from a session or token you have already verified. Never read it from a header or body field the client controls.

```ts
import express from 'express';
import { expressScopeMiddleware } from 'scopemw/express';

const app = express();
app.use(authenticate); // your own code, which sets req.auth
app.use(expressScopeMiddleware({ resolveTenant: (req) => req.auth?.orgId }));
```

There are adapters for [Express, Fastify, Hono and Next.js](./04-http-adapters.md).

## 3. Write queries as usual

```ts
app.get('/invoices/:id', async (req, res) => {
  const invoice = await db.invoice.findUnique({ where: { id: req.params.id } });
  invoice ? res.json(invoice) : res.sendStatus(404);
});
```

Another tenant's ID returns `null`. A query without a tenant throws `MissingScopeContextError`.

## Background jobs

Code outside a request needs a tenant too:

```ts
import { withTenant } from 'scopemw';

await withTenant(job.orgId, () => db.invoice.updateMany({ data: { status: 'SENT' } }));
```

`withScope()` does the same with more detail: a second level such as a workspace, the current user and their roles.

```ts
import { withScope } from 'scopemw';

await withScope(
  { tenantId: 'org_acme', secondaryTenantId: 'ws_prod', actorId: 'usr_42', roles: ['editor'] },
  () => db.note.findMany()
);
```

## Rules for scopes

- The scope follows the code that runs inside it, through `await`, timers and promises. Parallel requests never see each other's tenant.
- A query returned from `withTenant()` without `await` still runs inside that scope.
- A nested `withTenant()` for a different tenant throws `ScopeReentryError`. To switch on purpose, use [`unsafeSwitchTenant()`](./07-rollout.md#switch-tenant).
- Tenant IDs must be non-empty strings without control characters. The scope is frozen, so later code cannot change it.

## Run an example

[`examples/hono-drizzle`](https://github.com/brighteyekid/scopemw/tree/main/examples/hono-drizzle) is a complete app you can copy. CI installs the packed package into it and attacks it over HTTP.

Adding this to an app with existing traffic? [Roll it out in steps](./07-rollout.md).
