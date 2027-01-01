---
title: Prisma
description: What scopePrisma does to each kind of query, and which ones it refuses.
---

```ts
import { PrismaClient } from '@prisma/client';
import { scopePrisma } from 'scopemw/prisma';

export const db = scopePrisma(new PrismaClient(), {
  scopedModels: ['Invoice', 'Customer', 'Payment'],
});
```

scopemw reads relations and foreign keys from the client, so there is nothing else to declare. Prisma 5.5 to 7 is supported. Prisma 8 is not.

## Queries

| Operation                                                                                                   | What happens                                                        |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `findMany`, `findFirst`, `count`, `aggregate`, `groupBy`, `updateMany`, `updateManyAndReturn`, `deleteMany` | The tenant is added with `AND`, so an `OR` of yours cannot widen it |
| `findUnique`, `update`, `delete`, `upsert`                                                                  | The tenant is added next to the unique field                        |
| `create`, `createMany`, `createManyAndReturn`                                                               | Each row is checked and given the tenant                            |
| Changing the tenant of a row                                                                                | Refused, including through `{ set }` and a relation `connect`       |
| `cursor`                                                                                                    | Another tenant's row behaves as if it does not exist                |
| `$queryRaw`, `$executeRaw`, `findRaw`, `aggregateRaw` and operations scopemw does not know                  | Refused outside [`unsafeBypass()`](./07-rollout.md#bypass)          |

A filter on the tenant field may only name the current tenant. Other values, `not`, `contains`, comparisons and conditions inside `NOT` are refused, because they ask a question about other tenants.

scopemw copies the arguments once, checks the copy and passes that copy to Prisma. An object that returns a different value the second time it is read cannot get past the check.

## Relations

- To-many relations in `include`, `select` and `_count` are filtered at every level.
- Prisma cannot filter a to-one relation, so scopemw selects its tenant field, checks the result and removes the field again. A mismatch throws `OwnershipMismatchError`.
- Relation filters such as `some`, `none` and `is` only look at your tenant's rows. `every` is rewritten so that it reveals nothing about other rows.
- Ordering a shared model by a field of a scoped relation is refused, because the order would reveal other tenants' data.

## Nested writes

`create`, `createMany`, `connect`, `connectOrCreate`, `set`, `update`, `updateMany`, `upsert`, `delete`, `deleteMany` and `disconnect` are guarded at every depth.

`set` and a to-one `upsert` change rows your query does not name. scopemw looks those rows up first and refuses the write if one belongs to another tenant. This works on the model you call. Deeper inside a nested write they are refused.

Creating or attaching rows from the tenant's side is also refused:

```ts
// Refused
db.tenant.update({ where: { id }, data: { projects: { create: { name: 'New' } } } });
// Write this instead
db.project.create({ data: { name: 'New' } });
```

## Foreign keys

A raw foreign key can point at another tenant's row:

```ts
db.invoice.create({ data: { customerId: 'customer_of_another_tenant' } });
```

scopemw looks up each referenced row and refuses the write unless it belongs to the current tenant. That costs one query for each referenced model, and only when a write sets such a key. Keys that include the tenant column, such as `(customerId, tenantId)`, are already checked by your database and are skipped.

This covers every relation in your Prisma schema. For columns that are not part of a relation, see [Foreign keys without a relation](./06-access-control.md#foreign-keys-without-a-relation).

Inside `$transaction([...])`, a key that points at a missing row is left to the database, because an earlier query in the same array may create it.

## Transactions

`$transaction([...])` and interactive transactions keep the tenant and every check. Lookups run on the same transaction, so they see rows you have just written.

## Choosing how `findUnique` is checked

| `uniqueStrategy` | Behavior                                                          |
| ---------------- | ----------------------------------------------------------------- |
| `'downgrade'`    | Default. Adds the tenant filter; another tenant's ID gives `null` |
| `'post-check'`   | Runs the query unchanged, then checks the row and throws          |
| `'strict'`       | Adds the tenant field as part of the unique selector              |
