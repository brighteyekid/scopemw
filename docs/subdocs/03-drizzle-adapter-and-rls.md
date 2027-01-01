# 03 — Drizzle Adapter & PostgreSQL RLS

[Back to Master Index](../../DOCUMENT.md)

Requires `drizzle-orm` 0.31 or newer.

## Setup

```ts
import { createScopedDrizzle, createScopedDrizzleAsync } from 'scopemw/drizzle';

// Node.js: operators are loaded from your installed drizzle-orm
export const db = createScopedDrizzle(drizzleClient, { excludeModels: ['plans'] });

// Edge and ESM bundlers
// export const db = await createScopedDrizzleAsync(drizzleClient);
```

Every table needs the tenant column or a place in `excludeModels`. A table with neither throws, so a missing column is never mistaken for a shared table. In custom bundlers pass `{ drizzleOperators: { eq, and } }`. With `{ drizzleOperators: false }` reads are verified row by row and writes are rejected.

## Query coverage

| Drizzle API | Behavior |
| :--- | :--- |
| `select`, `selectDistinct` | The tenant condition is added at `from()` and again on every `where()` and join. Your conditions are parenthesized, so a raw `or` cannot escape |
| Joins (`inner`, `left`, `right`, `full`, `cross`) | Each joined table is filtered in `ON`, and in `WHERE` where the join type needs it |
| `$with` / `with`, subqueries, `union`, `exists`, `inArray` | Every part must come from the scoped client. Unscoped builders are rejected |
| `db.query.*` | `where` is scoped at every level of `with`, and returned rows are verified |
| `$count`, `batch`, `transaction` | Guarded like the queries they contain |
| `insert().values()` | Every row is checked and stamped |
| `onConflictDoUpdate` | `set` is checked and `setWhere` gets the tenant condition |
| `update`, `delete` | `set` cannot change the tenant; the condition is always present, even without `where()` |
| `.prepare()` | The statement only runs in the scope it was built in |
| `db.execute`, `run`, `all`, `get`, `values`, `$client`, `session`, unknown methods | Rejected with `RawQueryBlockedError` unless inside `unsafeBypass()` |
| `insert().select()`, `onDuplicateKeyUpdate` | Rejected |

`sql` fragments in scoped queries are rejected if they contain a subquery, a comment or unbalanced parentheses or quotes. This catches mistakes. It does not make it safe to pass user input to `sql.raw()`.

## PostgreSQL RLS (`withDrizzleRls`)

```ts
await withTenant('org_acme', () =>
  withDrizzleRls(db, async (tx) => tx.select().from(invoicesTable), {
    settingName: 'app.current_tenant_id', // default
  })
);
```

It opens a transaction and runs `SELECT set_config($1, $2, true)` with bound values, so the setting ends with the transaction and is safe behind PgBouncer in transaction mode. Setting names must match `namespace.name`. If you pass `secondarySettingName`, the scope must have a `secondaryTenantId`. Where `sql` cannot be loaded automatically, pass `sqlTag`, `buildSetConfigQuery` or `driver: 'pg'`.

```sql
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoices
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
```

Superusers and roles with `BYPASSRLS` ignore policies, so the application needs its own role.
