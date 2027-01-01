---
title: HTTP adapters
description: Set the tenant for each request in Express, Fastify, Hono and Next.js.
---

Each adapter takes `resolveTenant`, which returns the tenant ID or a full scope from your verified session. There is no default, and scopemw never reads a header by itself.

## Express

```ts
import { expressScopeMiddleware } from 'scopemw/express';

app.use(expressScopeMiddleware({ resolveTenant: (req) => req.auth?.orgId }));
```

## Fastify

```ts
import { fastifyScopeHook } from 'scopemw/fastify';

fastify.addHook('onRequest', fastifyScopeHook({ resolveTenant: (req) => req.user?.orgId }));
```

It also works in `preParsing`, `preValidation` and `preHandler`.

## Hono

```ts
import { honoScopeMiddleware } from 'scopemw/hono';

app.use('*', honoScopeMiddleware({ resolveTenant: (c) => c.get('session')?.orgId }));
```

## Next.js Server Actions

```ts
import { withTenantAction } from 'scopemw/next';

export const listInvoices = withTenantAction(
  async () => (await getSession())?.orgId,
  async () => db.invoice.findMany()
);
```

## Users, roles and workspaces

Return an object to set more than the tenant:

```ts
expressScopeMiddleware({
  resolveTenant: (req) =>
    req.auth && {
      tenantId: req.auth.orgId,
      actorId: req.auth.userId,
      roles: req.auth.roles,
    },
});
```

## When there is no tenant

| `resolveTenant`                                                  | Express, Fastify, Hono               | Next.js                           |
| ---------------------------------------------------------------- | ------------------------------------ | --------------------------------- |
| Returns nothing                                                  | Responds with `401`                  | Throws `MissingScopeContextError` |
| Returns an array, a number, an empty string or a malformed scope | The request is stopped               | Throws                            |
| Throws or rejects                                                | The error goes to your error handler | Throws                            |

To send your own response, pass `onMissing`.
