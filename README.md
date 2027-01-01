<div align="center">
  <a href="https://scopemw.vercel.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://scopemw.vercel.app/logo-dark.svg">
      <img alt="scopemw logo" src="https://scopemw.vercel.app/logo-light.svg" height="96">
    </picture>
  </a>
  <h1>scopemw</h1>

<a href="https://www.npmjs.com/package/scopemw"><img alt="npm version" src="https://img.shields.io/npm/v/scopemw.svg?style=for-the-badge&labelColor=000000"></a>
<a href="https://github.com/brighteyekid/scopemw/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/brighteyekid/scopemw/ci.yml?branch=main&style=for-the-badge&labelColor=000000&label=CI"></a>
<a href="https://github.com/brighteyekid/scopemw/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/npm/l/scopemw.svg?style=for-the-badge&labelColor=000000"></a>

</div>

scopemw keeps every Prisma and Drizzle query inside its tenant. You set the tenant once for each request. After that, each query is filtered, checked or refused before it reaches the database.

It has no runtime dependencies, and adapters for Express, Fastify, Hono and Next.js. [Try it in your browser.](https://scopemw.vercel.app)

## Getting started

```bash
npm install scopemw
```

You need Node.js 18.18 or later, and Prisma 5.5 to 7 or Drizzle 0.31 or later.

```ts
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { scopePrisma } from 'scopemw/prisma';
import { expressScopeMiddleware } from 'scopemw/express';

// 1. Wrap your client, and list the models that have a tenantId
const db = scopePrisma(new PrismaClient(), { scopedModels: ['Invoice', 'Customer'] });

// 2. Set the tenant from your verified session
const app = express();
app.use(authenticate); // your own code, which sets req.auth
app.use(expressScopeMiddleware({ resolveTenant: (req) => req.auth?.orgId }));

// 3. Write queries as usual
app.get('/invoices/:id', async (req, res) => {
  const invoice = await db.invoice.findUnique({ where: { id: req.params.id } });
  invoice ? res.json(invoice) : res.sendStatus(404);
});
```

Another tenant's ID gives a 404. A query without a tenant throws.

With Drizzle, wrap the client like this:

```ts
import { createScopedDrizzle } from 'scopemw/drizzle';

const db = createScopedDrizzle(drizzle(pool), { excludeModels: ['plans'] });
```

## Why not a simple filter?

The usual `$extends` snippet adds `tenantId` to `where`. In [twelve attacks on a real database](https://scopemw.vercel.app/docs/security), it stops six. scopemw stops all twelve, including these:

- relations loaded with `include`
- rows created in, or moved to, another tenant
- foreign keys that point at another tenant's row
- raw SQL
- background jobs that never set a tenant

Run them yourself with `npm run bench:compare`. The guard adds [about 5 µs](https://scopemw.vercel.app/docs/performance) to a query.

## Documentation

- [Getting started](https://scopemw.vercel.app/docs/getting-started)
- [Prisma](https://scopemw.vercel.app/docs/prisma) and [Drizzle](https://scopemw.vercel.app/docs/drizzle)
- [HTTP adapters](https://scopemw.vercel.app/docs/http-adapters)
- [PostgreSQL row-level security](https://scopemw.vercel.app/docs/postgres-rls)
- [Users and roles](https://scopemw.vercel.app/docs/access-control)
- [Roll out to a live app](https://scopemw.vercel.app/docs/rollout)
- [API reference](https://scopemw.vercel.app/docs/api-reference)
- [Security and limits](https://scopemw.vercel.app/docs/security)

## Contributing

See the [contributing guide](https://github.com/brighteyekid/scopemw/blob/main/CONTRIBUTING.md). Changes are listed in the [changelog](https://github.com/brighteyekid/scopemw/blob/main/CHANGELOG.md).

If you find a way around the guard, please [report it privately](https://github.com/brighteyekid/scopemw/security/advisories/new).

## License

[MIT](https://github.com/brighteyekid/scopemw/blob/main/LICENSE)
