---
title: Security
description: The attacks scopemw is tested against, and what remains your responsibility.
---

## Attacks on a real database

`npm run bench:compare` runs these against Prisma Client and SQLite. “Naive” is the common `$extends` snippet that merges `tenantId` into `where`.

| Attack                                        | Prisma | Naive   | scopemw |
| --------------------------------------------- | ------ | ------- | ------- |
| `findMany()` without `where`                  | Leaked | Blocked | Blocked |
| `OR` that widens the filter                   | Leaked | Blocked | Blocked |
| Forged `tenantId`                             | Leaked | Blocked | Blocked |
| `NOT: { tenantId }`                           | Leaked | Blocked | Blocked |
| `include` of a to-many relation               | Leaked | Leaked  | Blocked |
| `findUnique` with another tenant's ID         | Leaked | Blocked | Blocked |
| `update` with another tenant's ID             | Leaked | Blocked | Blocked |
| Moving a row with `tenantId: { set }`         | Leaked | Leaked  | Blocked |
| `create` for another tenant                   | Leaked | Leaked  | Blocked |
| No tenant set, as in a background job         | Leaked | Leaked  | Blocked |
| `$queryRawUnsafe`                             | Leaked | Leaked  | Blocked |
| To-one relation that points at another tenant | Leaked | Leaked  | Blocked |
| **Blocked**                                   | 0      | 6       | 12      |

The test suite covers more: getters and proxies, cursors, relation filters and ordering used to guess data, nested writes, fluent calls, joins, CTEs, unions, prepared statements and raw fragments. It runs on Prisma with SQLite, Drizzle with SQLite, and PostgreSQL.

## What you need to do

- **Resolve the tenant from a verified session.** scopemw trusts what `resolveTenant` returns.
- **Never pass user input to `sql.raw()`.** The check on raw fragments catches mistakes, not attackers.
- **Turn off bypass where you do not need it.** Set `allowBypass: false` on the client your public API uses.
- **Keep one client.** Queries on an unwrapped client are not guarded. Export only the scoped one.

## Limits

- Shadow mode reports a foreign row only if the query returned its tenant column.
- ID columns that no relation describes are not checked unless you [add a rule](./06-access-control.md#foreign-keys-without-a-relation) or set `strictForeignKeys`.
- On Drizzle, a key to another tenant's row is stored as `NULL` if the column allows it. The write itself succeeds.
- Prisma's lookups run just before the write, as separate queries. A row that changes owner in between is not noticed. Use [row-level security](./05-postgres-rls.md) or a composite foreign key if rows can change tenant.
- Prisma 8 is not supported.

## Report a vulnerability

Please [report it privately](https://github.com/brighteyekid/scopemw/security/advisories/new), not in a public issue.
