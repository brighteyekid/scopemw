---
title: Drizzle
description: How each Drizzle query is scoped, and how foreign keys are checked inside the write.
---

```ts
import { createScopedDrizzle } from 'scopemw/drizzle';

export const db = createScopedDrizzle(drizzle(pool), { excludeModels: ['plans'] });
```

Every table needs the tenant column or a place in `excludeModels`. A table with neither throws, so a forgotten column is never mistaken for a shared table.

scopemw loads `eq`, `and` and `sql` from your installed `drizzle-orm`. In an edge runtime or a bundle where that is not possible, use `await createScopedDrizzleAsync(client)` or pass them yourself:

```ts
import { and, eq, sql } from 'drizzle-orm';

createScopedDrizzle(client, { drizzleOperators: { eq, and, sql } });
```

## Queries

| API                                                            | What happens                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `select`, `selectDistinct`                                     | The tenant condition is always present, and yours is put in parentheses next to it |
| Joins                                                          | Each joined table is filtered                                                      |
| CTEs, subqueries, `union`, `exists`, `inArray`                 | Every part must come from the scoped client                                        |
| `db.query`                                                     | Filtered at every level of `with`, and the returned rows are checked               |
| `$count`, `batch`, `transaction`                               | Guarded like the queries inside them                                               |
| `insert().values()`                                            | Each row is checked and given the tenant                                           |
| `onConflictDoUpdate`                                           | Only updates a row that belongs to the tenant                                      |
| `update`, `delete`                                             | Filtered even without `where()`; `set()` cannot change the tenant                  |
| `.prepare()`                                                   | The statement only runs for the tenant it was prepared for                         |
| `execute`, `run`, `all`, `get`, `values`, `$client`, `session` | Refused outside [`unsafeBypass()`](./07-rollout.md#bypass)                         |
| `insert().select()`, `onDuplicateKeyUpdate`                    | Refused                                                                            |

## Foreign keys

scopemw finds foreign keys declared with `.references()`, `foreignKey()` or `relations()`. When a write sets one, the check becomes part of the same SQL statement:

```sql
insert into invoices (id, tenant_id, customer_id)
values ($1, $2, nullif($3, (/* $3, if that customer belongs to another tenant */)))
```

A key that points at another tenant's row is stored as `NULL`. If the column is `NOT NULL`, the database rejects the write. There is no extra query, and it works in batches and prepared statements.

Keys that include the tenant column are already checked by your database and are skipped.

## Raw SQL fragments

`sql` fragments are refused if they contain a subquery, a comment or unbalanced parentheses or quotes. This catches mistakes. It does not make `sql.raw()` safe for user input.
