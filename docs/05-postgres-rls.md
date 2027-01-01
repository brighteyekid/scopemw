---
title: PostgreSQL row-level security
description: Add a second layer in the database that holds even when application code is wrong.
---

Row-level security (RLS) makes PostgreSQL itself filter rows. scopemw sets the tenant for the policies to read.

## 1. Add a policy to each table

```sql
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoices
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
```

## 2. Connect with an ordinary role

Superusers and roles with `BYPASSRLS` ignore every policy. Create a role for the app:

```sql
CREATE ROLE app LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app;
```

## 3. Run queries in a scoped transaction

```ts
import { withPrismaRls } from 'scopemw/prisma';
import { withDrizzleRls } from 'scopemw/drizzle';

await withTenant('org_acme', () => withPrismaRls(prisma, (tx) => tx.invoice.findMany()));
await withTenant('org_acme', () => withDrizzleRls(db, (tx) => tx.select().from(invoices)));
```

Each opens a transaction and calls `set_config($1, $2, true)` with bound values. The setting ends with the transaction, so nothing stays on a pooled connection. This also works behind PgBouncer in transaction mode.

If you pass a scoped client, its checks stay active inside the callback.

## Options

| Option                 | Default                   | Meaning                                                                   |
| ---------------------- | ------------------------- | ------------------------------------------------------------------------- |
| `settingName`          | `app.current_tenant_id`   | The setting your policies read. It must have the form `namespace.name`    |
| `secondarySettingName` | none                      | A setting for the second level. The scope must have a `secondaryTenantId` |
| `sqlTag`               | loaded from `drizzle-orm` | Drizzle only. Pass `sql` where it cannot be loaded automatically          |
