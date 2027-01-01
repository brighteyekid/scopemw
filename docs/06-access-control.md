---
title: Users and roles
description: Scope private rows to a user, allow operations by role, and check extra ID columns.
---

## Private rows

Use `actorField` for rows that belong to one user within a tenant:

```ts
const db = scopePrisma(prisma, {
  actorField: 'userId',
  actorScopedModels: ['Draft', 'PrivateNote'],
  actorBypassRoles: ['admin'],
});
```

Queries on those models are then filtered by tenant and by `actorId`. Without an `actorId` they throw. Users with a role in `actorBypassRoles` see the whole tenant. If you leave out `actorScopedModels`, the rule applies to every scoped model.

## Roles

`createPolicyEvaluator()` decides which role may run which operation:

```ts
import { createPolicyEvaluator, scopePrisma } from 'scopemw';

const db = scopePrisma(prisma, {
  authorize: createPolicyEvaluator({
    rolePermissions: {
      viewer: ['findMany', 'findFirst', 'findUnique'],
      editor: ['create', 'update'],
      admin: ['*'],
    },
    roleInherits: { editor: ['viewer'] },
    modelRoles: { Billing: ['admin'] },
  }),
});
```

A user without roles is refused with `PolicyDeniedError`. For Drizzle, use its operation names: `select`, `insert`, `update` and `delete`.

`authorize` can be any function. With Prisma it may be asynchronous, so it can ask OPA, SpiceDB or OpenFGA:

```ts
authorize: async ({ ctx, model, operation }) => policy.check(ctx.actorId, operation, model),
```

## Foreign keys without a relation

Foreign keys in your [Prisma](./02-prisma.md#foreign-keys) or [Drizzle](./03-drizzle.md#foreign-keys) schema are checked automatically. For other ID columns, add a rule:

```ts
scopePrisma(prisma, {
  foreignKeyMap: {
    sourceInvoiceId: 'Invoice', // look it up and refuse another tenant's row
    couponCode: { model: 'Coupon', targetField: 'code' },
    legacyOrgId: { model: 'LegacyOrg', mode: 'reject' }, // never allow it
  },
});
```

Drizzle cannot look up a column that its schema does not connect to a table, so there these rules always refuse the write.

Set `strictForeignKeys: true` to refuse every column ending in `Id` or `_id` that is neither checked nor allowed. List harmless ones in `allowedScalarIdFields`, for example `['stripePriceId']`.
