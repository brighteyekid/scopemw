# 02 — Prisma Adapter & AST Guard

[Back to Master Index](../../DOCUMENT.md)

## Setup

Prefer `scopePrisma(prisma, config)` over raw `createPrismaScopeExtension(config)` so `scopemw` receives the Prisma client reference needed for `uniqueStrategy: 'downgrade'` and `foreignKeyMap` `mode: 'verify'`.

```ts
import { PrismaClient } from '@prisma/client';
import { scopePrisma, withPrismaRls } from 'scopemw/prisma';

const prisma = new PrismaClient();
export const db = scopePrisma(prisma, {
  scopedModels: ['Invoice', 'Customer', 'Payment'],
  relationMap: {
    invoices: 'Invoice',
    customer: { model: 'Customer', kind: 'one' },
  },
  uniqueStrategy: 'downgrade', // 'downgrade' | 'post-check' | 'strict'
  mode: 'enforce',
});
```

## Query AST Spoof Detection (`inspectWhereForSpoofing`)

Before rewriting any query, `scopemw` recursively walks the `where` AST (bounded by `maxDepth`, default `12`, failing closed if exceeded, and tracking visited nodes separately inside vs. outside `NOT` clauses to block shared-object `{ AND: [x, { NOT: x }] }` bypasses):

- Blocks mismatched scalar values (`tenantId: 'org_victim'`), `null`, `equals`, and `in` arrays containing any foreign tenant.
- Blocks forbidden operators on `tenantField` / `secondaryTenantField` / `actorField`: `not`, `notIn`, `gt`, `gte`, `lt`, `lte`, `startsWith`, `endsWith`, `contains`, `search`.
- Blocks any tenant predicate placed inside a `NOT` clause.
- Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`) on shallow clones.

## Strict `AND` Wrapping & `uniqueStrategy`

- **Reads (`findMany`, `findFirst`, `count`, `aggregate`, `groupBy`) & bulk mutations (`updateMany`, `deleteMany`):** Rewritten via `wrapWhereStrict()` into `{ AND: [originalWhere, { tenantId }] }`, defeating `OR` smuggling (`{ OR: [{ id }, { isPublic: true }] }`).
- **Single unique mutations (`update`, `delete`, `upsert`):** Rewritten via `wrapWhereUniqueStrict()` preserving top-level unique selector fields (`id`) required by Prisma's `WhereUniqueInput` while appending `{ tenantId }` to top-level `AND`.
- **`findUnique` / `findUniqueOrThrow`:**
  - `'downgrade'` (default): Rewrites to `findFirst` / `findFirstOrThrow` with strict `AND` wrapping (no schema changes required; inside `withPrismaRls` transactions it stays on the active transaction client via `wrapWhereUniqueStrict`).
  - `'post-check'`: Auto-injects `tenantField` (and `secondaryTenantField` / `actorField`) into explicit `select`, verifies ownership via `assertOwnership()`, and strips injected fields before returning.
  - `'strict'`: Injects `tenantField` directly into `where` (requires a compound unique index such as `@@unique([id, tenantId])`).

## Nested Relations, Relation Filter Oracles & Nested Writes

- **To-many `include` / `select` (`kind: 'many'`):** Injects strict tenant `where` filters recursively.
- **To-one `include` / `select` (`kind: 'one'`):** Avoids invalid Prisma `{ where }` on to-one selects; instead auto-injects `tenantField` into nested `select`, verifies returned rows via `assertOwnership()`, and strips injected fields.
- **Relation filter oracles (`is`, `isNot`, `some`, `every`, `none`, and to-one shorthand):** Recursively wrapped with `wrapWhereStrict()` on both scoped and excluded models.
- **Nested writes (`create`, `createMany`, `connect`, `connectOrCreate`, `update`, `updateMany`, `upsert`, `delete`, `set`, `disconnect`):** Stamps `tenantField` on creates, injects tenant filters on connect/disconnect/set/update targets, and blocks `{ set: 'org_victim' }` atomic reassignment.

## Raw Queries & PostgreSQL RLS (`withPrismaRls`)

- Raw operations (`$queryRaw`, `$queryRawUnsafe`, `$queryRawTyped`, `$executeRaw`, `$executeRawUnsafe`, `$runCommandRaw`) throw `RawQueryBlockedError` unless inside an audited `unsafeBypass()`.
- `withPrismaRls(db, async (tx) => ...)` runs `SELECT set_config('app.current_tenant_id', $1, true)` inside an interactive `$transaction` using an unexported internal bypass so `set_config` never self-blocks or triggers `onBypass` (even when `allowBypass: false`), while keeping all queries inside `fn(tx)` fully guarded.
