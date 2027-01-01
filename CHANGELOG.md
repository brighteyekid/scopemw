# Changelog

## 0.2.0

Security release. Every issue below was reproduced on a real database first. Upgrade if you use 0.1.0.

### Fixed: Prisma

- `tenant: { connect }` on an update moved a row to another tenant.
- Queries on shared models without a tenant leaked scoped rows through `include`.
- Relations missing from `relationMap` leaked through `include`. Relations are now read from the Prisma schema, and unknown ones are rejected.
- `_count: true` counted other tenants' rows.
- `cursor` on another tenant's row revealed where it sorts. It now behaves as not found.
- Filters and `orderBy` through a shared model could probe scoped rows. `every` did the same.
- Nested to-one `update`, `delete` and `disconnect` could change another tenant's row.
- `findUnique` was rewritten to `findFirst` on the base client: it left interactive transactions, failed on compound keys, and made batch `$transaction([...])` hang. It now stays a `findUnique` with an added tenant filter.
- Unknown operations, `findRaw` and `aggregateRaw` are blocked on scoped models.

### Fixed: Drizzle

- A raw `or` in `where` escaped the tenant filter, including on `delete` and `update`.
- These shapes were not scoped: `.catch()`, CTEs, `$count`, unions, subqueries, `where()` before a join, `update().from()`, nested `db.query` relations with partial columns, `insert().select()`.
- `db.all`, `db.get`, `db.values`, `db.$client`, `db.session` and raw subqueries bypassed the guard. They are blocked.
- Class instances passed to `values()` skipped the spoof check.
- A prepared statement built for one tenant could run for another.

### Fixed: context, HTTP and RLS

- Nested `withTenant` for a different tenant was allowed. It throws `ScopeReentryError`; use `unsafeSwitchTenant` for audited switches.
- A lazy query returned from `withTenant` ran outside its scope.
- The Fastify hook used `enterWith()`. It now uses `run()`.
- Errors thrown after an async `resolveTenant` were swallowed by the Express and Fastify adapters.
- PostgreSQL setting names must have the form `namespace.name`.
- Query arguments are copied once before inspection, so getters and proxies cannot return a different value later.

### Changed (breaking)

- The stricter checks above throw where 0.1.0 let a query through.
- Peer ranges: `@prisma/client >=5.5.0 <8`, `drizzle-orm >=0.31.0`.
- Drizzle tables without a tenant column must be listed in `excludeModels`.
- Nested to-one `upsert` on scoped models is rejected.

### Added

- `unsafeSwitchTenant`, `ScopeReentryError`, the `tenantRelation` option.
- Shadow mode reports foreign rows that a query returned.
- CommonJS type declarations, checked under `NodeNext`, `Node16` and `Bundler`.
- Integration tests on real Prisma, Drizzle and PostgreSQL RLS, and a runnable Hono + Drizzle example.

## 0.1.0

Initial release.
