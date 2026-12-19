# 03 — Drizzle Adapter & PostgreSQL RLS

[Back to Master Index](../../DOCUMENT.md)

## Zero-Config Operator Resolution (Node.js & Edge/ESM)

`scopemw` keeps `dependencies: {}` while still injecting native Drizzle SQL `WHERE` predicates automatically:

- **Node.js (`createScopedDrizzle`):** Synchronously resolves `{ eq, and }` from the host application's installed `drizzle-orm` via guarded `createRequire`.
- **Edge / ESM bundlers (`createScopedDrizzleAsync`):** Falls back to `await import('drizzle-orm')` asynchronously when synchronous `createRequire` is unavailable.
- **Explicit override:** Pass `{ drizzleOperators: { eq, and } }` explicitly in custom bundlers, or `{ drizzleOperators: false }` to force fail-closed mode without SQL operator injection.

```ts
import { eq, sql } from 'drizzle-orm';
import {
  createScopedDrizzle,
  createScopedDrizzleAsync,
  withDrizzleRls,
  withTenant,
} from 'scopemw/drizzle';

// Node.js synchronous setup
export const db = createScopedDrizzle(drizzleClient);

// Edge / ESM async setup
// export const db = await createScopedDrizzleAsync(drizzleClient);
```

## Guarded Query & Mutation Surface

| Drizzle Operation | Enforced Behavior |
| :--- | :--- |
| `db.select().from(t)` / `selectDistinct()` | Injects `eq(t.tenantId, activeTenant)` (+ `secondaryTenantField` + `actorField`) into `.where()` or automatically at terminal execution (`.then`, `.all`, `.get`, `.values`, `.execute`, `.prepare`). Also enforces `modelModes` & `enforceOperations` when context is missing. |
| `innerJoin` / `leftJoin` / `rightJoin` / `fullJoin` / `crossJoin` | Resolves joined table's `modelModes` and runs `authorize` (`PolicyDeniedError` on deny). Injects tenant condition onto `ON` clause (and into `WHERE` for `rightJoin`, `fullJoin`, and `crossJoin`). |
| `db.query.<table>.findMany` / `findFirst` | Injects SQL `where: (fields, ops) => ...` combining user filters with tenant/secondary/actor predicates, plus post-query `assertOwnership()` defense-in-depth. |
| `db.insert(t).values(...)` | Runs `foreignKeyMap` & `strictForeignKeys` checks, blocks spoofed `tenantId` / `actorId`, and stamps active context fields. |
| `.onConflictDoUpdate({ target, set, setWhere })` | Guards `set` against tenant/FK spoofing and injects tenant predicate into `setWhere` (respects `enforceOperations: ['insert.onConflictDoUpdate']`). |
| `db.update(t).set(...).where(...)` | Guards `set` against tenant/actor/FK spoofing and forces `and(userWhere, tenantCond)` at SQL level (or fails closed with `RawQueryBlockedError` if `drizzleOperators: false`). |
| `db.delete(t).where(...)` | Forces `and(userWhere, tenantCond)` at SQL level so cross-tenant rows can never be deleted. |
| `db.transaction(async (tx) => ...)` | Automatically wraps `tx` with `createScopedDrizzle(tx, config)` using the same guard configuration. |
| `db.execute()` / `db.run()` | Blocked with `RawQueryBlockedError` unless inside an allowed `unsafeBypass()`. |
| `db.scoped(table)` | Helper returning `{ where, insert, assertRows, eq }` for manual composition. |

## PostgreSQL RLS (`withDrizzleRls`)

```ts
await withTenant('org_acme', () =>
  withDrizzleRls(
    db,
    async (tx) => tx.select().from(invoicesTable),
    { sqlTag: sql, settingName: 'app.current_tenant_id' }
  )
);
```

Supports `sqlTag: sql` (from `drizzle-orm`), `buildSetConfigQuery`, or `driver: 'pg'`. Validates PostgreSQL setting names against `/^[a-z_][a-z0-9_.]*$/i` and runs `SELECT set_config(..., true)` via the unexported internal RLS bypass so `withDrizzleRls` continues working even when `allowBypass: false`.
