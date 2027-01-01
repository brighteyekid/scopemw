# 02 — Prisma Adapter & AST Guard

[Back to Master Index](../../DOCUMENT.md)

## Setup

Use `scopePrisma(prisma, config)`. It reads the relations from your Prisma schema, and it needs the client to verify cursors and foreign keys. `createPrismaScopeExtension(config)` without a client treats every relation that is not in `relationMap` as unknown and rejects it.

```ts
import { PrismaClient } from '@prisma/client';
import { scopePrisma } from 'scopemw/prisma';

export const db = scopePrisma(new PrismaClient(), {
  scopedModels: ['Invoice', 'Customer', 'Payment'],
});
```

| Prisma | Support |
| :--- | :--- |
| 5.5 to 6 | Relations, their kind and foreign keys are detected |
| 7 | Relations are detected. Declare to-one relations as `relationMap: { customer: { model: 'Customer', kind: 'one' } }`, and set `tenantRelation` if `tenantId` backs a relation. `_count: true` is rejected; use `_count: { select: ... }` |
| 8 | Not supported |

## One verified copy

Arguments are copied once into plain objects before anything is inspected, and that copy is what Prisma receives. A getter, proxy or class instance cannot show one tenant to the check and another to the query. Cyclic arguments and filters that are not plain objects are rejected.

## Spoof detection (`inspectWhereForSpoofing`)

The `where` tree is walked up to `maxDepth` (default `12`, deeper trees are rejected). On `tenantField`, `secondaryTenantField` and `actorField`:

- Only the active value is accepted, as a scalar, `equals`, or an `in` list that contains nothing else. `null`, other tenants and type mismatches such as `123` for `'123'` are rejected.
- `not`, `notIn`, `gt`, `gte`, `lt`, `lte`, `startsWith`, `endsWith`, `contains` and `search` are rejected.
- Any tenant condition inside `NOT` is rejected.

## Operations

| Operations | Behavior |
| :--- | :--- |
| `findMany`, `findFirst`, `findFirstOrThrow`, `count`, `aggregate`, `groupBy`, `updateMany`, `updateManyAndReturn`, `deleteMany` | `where` becomes `{ AND: [callerWhere, { tenantId }] }` |
| `findUnique`, `findUniqueOrThrow`, `update`, `delete`, `upsert` | The unique selector stays at the top level and the tenant is added in `AND` |
| `create`, `createMany`, `createManyAndReturn`, `upsert.create` | Every row is checked and stamped with the tenant |
| `update` data, `upsert.update` | Changing the tenant is rejected, including `{ set }` and `connect` on the tenant relation |
| `cursor` at any level | Looked up first; a cursor on a foreign row behaves as not found |
| Raw queries, `findRaw`, `aggregateRaw`, unknown operations | Rejected with `RawQueryBlockedError` unless inside `unsafeBypass()` |

`uniqueStrategy` controls `findUnique`:

- `'downgrade'` (default): keeps `findUnique` and adds the tenant filter. The name is historical; the query is no longer rewritten to `findFirst`, so batching and transactions work.
- `'post-check'`: runs the query unchanged and verifies the returned row.
- `'strict'`: adds `tenantField` next to the unique selector.

## Relations

- **To-many `include` / `select` and `_count`** get a tenant filter at every level. `_count: true` is expanded so each relation can be filtered.
- **To-one `include` / `select`** cannot be filtered in Prisma. The tenant field is selected, verified on the result, and removed again. A mismatch throws `OwnershipMismatchError`.
- **Relation filters** (`is`, `isNot`, `some`, `none`, to-one shorthand) are scoped inside. `every` is rewritten to `none: { NOT: ... }` over your own rows so it reveals nothing about foreign ones.
- **`orderBy`** on a shared model through a scoped relation is rejected, because the order would reveal foreign data.
- **Shared models without a tenant** can be read, but not as a path into scoped models.

## Nested writes

`create`, `createMany`, `connect`, `connectOrCreate`, `set`, `update`, `updateMany`, `upsert`, `delete`, `deleteMany` and `disconnect` are guarded at any depth: rows are stamped and targets filtered by tenant. Two forms are rejected because Prisma offers no safe equivalent:

- `upsert` on a to-one relation to a scoped model. Use separate `update` and `create` calls.
- Creating or attaching scoped rows from the tenant's side, such as `tenant.update({ data: { projects: { connect } } })`. Write through the scoped model.

Nested `set` never attaches a foreign row. It does detach every other child of that parent, and Prisma offers no way to limit that to your rows. If a foreign row was attached earlier through a raw foreign key, `set` clears its key. Composite foreign keys prevent that state.

## Transactions and PostgreSQL RLS (`withPrismaRls`)

`$transaction([...])` and interactive transactions keep the scope and the guard, and verification queries run on the same transaction.

`withPrismaRls(db, async (tx) => ...)` opens an interactive transaction and runs `SELECT set_config($1, $2, true)` with bound values before your callback. Queries inside stay guarded, and it works with `allowBypass: false`.
