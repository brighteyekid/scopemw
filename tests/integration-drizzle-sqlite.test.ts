import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  CrossTenantSpoofError,
  OwnershipMismatchError,
  RawQueryBlockedError,
  createScopedDrizzle,
  unsafeBypass,
  withTenant,
} from '../src/index.js';
import type { DrizzleLikeDb, ViolationEvent } from '../src/types.js';

const customers = sqliteTable('customers', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  name: text('name').notNull(),
});

const invoices = sqliteTable('invoices', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  customerId: text('customer_id').notNull(),
  amount: integer('amount').notNull(),
  pii: text('pii').notNull(),
});

function createRealSqliteFixture() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE customers (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE invoices (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      pii TEXT NOT NULL
    );
  `);

  const realDb = drizzle(sqlite);

  realDb
    .insert(customers)
    .values([
      { id: 'cust_a1', tenantId: 'org_attacker', name: 'Attacker Corp' },
      { id: 'cust_v1', tenantId: 'org_victim', name: 'Victim Corp' },
    ])
    .run();

  realDb
    .insert(invoices)
    .values([
      {
        id: 'inv_a1',
        tenantId: 'org_attacker',
        customerId: 'cust_a1',
        amount: 1200,
        pii: 'OWN-DATA',
      },
      {
        id: 'inv_v1',
        tenantId: 'org_victim',
        customerId: 'cust_v1',
        amount: 99000,
        pii: 'VICTIM-SSN-999',
      },
    ])
    .run();

  return { sqlite, realDb };
}

describe('Real-Engine Integration: Drizzle ORM + better-sqlite3 (zero mocks)', () => {
  it('1. unscoped select().from(invoices) automatically throws OwnershipMismatchError on real SQLite rows', async () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const db = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: false,
      }) as unknown as typeof realDb & {
        scoped: ReturnType<typeof createScopedDrizzle>['scoped'];
      };

      // Developer forgot .where() -> SQLite returns both org_attacker and org_victim rows -> scopemw blocks!
      await assert.rejects(
        () => withTenant('org_attacker', async () => db.select().from(invoices)),
        OwnershipMismatchError
      );

      // Synchronous .all() terminal on better-sqlite3 also blocks cross-tenant leakage
      assert.throws(
        () => withTenant('org_attacker', () => db.select().from(invoices).all()),
        OwnershipMismatchError
      );
    } finally {
      sqlite.close();
    }
  });

  it('2. properly scoped select().from(invoices).where(eq(...)) returns only active tenant rows', async () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const db = createScopedDrizzle(
        realDb as unknown as DrizzleLikeDb
      ) as unknown as typeof realDb & {
        scoped: ReturnType<typeof createScopedDrizzle>['scoped'];
      };

      const rows = await withTenant('org_attacker', async () =>
        db.select().from(invoices).where(eq(invoices.tenantId, 'org_attacker'))
      );

      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.id, 'inv_a1');
      assert.equal(rows[0]?.tenantId, 'org_attacker');
    } finally {
      sqlite.close();
    }
  });

  it('3. db.scoped(invoices).insert() stamps tenantId into real SQLite and blocks spoofed INSERT before DB', async () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const db = createScopedDrizzle(
        realDb as unknown as DrizzleLikeDb
      ) as unknown as typeof realDb & {
        scoped: ReturnType<typeof createScopedDrizzle>['scoped'];
      };

      await withTenant('org_attacker', async () => {
        // Spoofed insert throws CrossTenantSpoofError before SQLite ever sees the row
        assert.throws(
          () =>
            db.scoped(invoices).insert({
              id: 'inv_spoof',
              tenantId: 'org_victim',
              customerId: 'cust_v1',
              amount: 1,
              pii: 'SPOOF',
            }),
          CrossTenantSpoofError
        );

        // Stamped insert writes cleanly to SQLite with active tenantId
        const stamped = db.scoped(invoices).insert({
          id: 'inv_a2',
          customerId: 'cust_a1',
          amount: 4500,
          pii: 'NEW-OWN',
        }) as typeof invoices.$inferInsert;

        realDb.insert(invoices).values(stamped).run();
      });

      const allRows = realDb.select().from(invoices).all();
      assert.equal(
        allRows.some((r) => r.id === 'inv_spoof'),
        false
      );
      const inserted = allRows.find((r) => r.id === 'inv_a2');
      assert.equal(inserted?.tenantId, 'org_attacker');
      assert.equal(inserted?.amount, 4500);
    } finally {
      sqlite.close();
    }
  });

  it('4. raw SQL db.run() / db.execute() fails with RawQueryBlockedError unless wrapped in unsafeBypass()', async () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const db = createScopedDrizzle(
        realDb as unknown as DrizzleLikeDb
      ) as unknown as typeof realDb & {
        scoped: ReturnType<typeof createScopedDrizzle>['scoped'];
      };

      assert.throws(
        () => withTenant('org_attacker', () => db.run(sql`DELETE FROM invoices`)),
        RawQueryBlockedError
      );

      // Inside audited unsafeBypass(), raw SQL runs cleanly
      await unsafeBypass({ reason: 'maintenance cleanup job', actor: 'ops:sqlite' }, async () => {
        db.run(sql`DELETE FROM invoices WHERE id = 'inv_v1'`);
      });

      const remaining = realDb.select().from(invoices).all();
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.id, 'inv_a1');
    } finally {
      sqlite.close();
    }
  });

  it('5. shadow mode allows real SQLite query while emitting ViolationEvent with stack trace', async () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const violations: ViolationEvent[] = [];
      const shadowDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        mode: 'shadow',
        onViolation: (ev) => violations.push(ev),
      }) as unknown as typeof realDb;

      const rows = await withTenant('org_attacker', async () => shadowDb.select().from(invoices));
      assert.equal(rows.length, 2);
      assert.equal(violations.length, 1);
      assert.equal(violations[0]?.code, 'OWNERSHIP_MISMATCH');
      assert.equal(violations[0]?.mode, 'shadow');
      assert.equal(typeof violations[0]?.stack, 'string');
    } finally {
      sqlite.close();
    }
  });

  it('6. fail-closed mode (drizzleOperators: false) blocks update/delete and leaves victim row untouched', () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const db = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: false,
      }) as unknown as typeof realDb;

      assert.throws(
        () =>
          withTenant('org_attacker', () =>
            db.update(invoices).set({ amount: 0 }).where(eq(invoices.id, 'inv_v1')).run()
          ),
        RawQueryBlockedError
      );

      assert.throws(
        () =>
          withTenant('org_attacker', () =>
            db.delete(invoices).where(eq(invoices.id, 'inv_v1')).run()
          ),
        RawQueryBlockedError
      );

      assert.throws(
        () => withTenant('org_attacker', () => db.delete(invoices).run()),
        RawQueryBlockedError
      );

      const victimRows = realDb.select().from(invoices).where(eq(invoices.id, 'inv_v1')).all();
      assert.equal(victimRows.length, 1);
      assert.equal(victimRows[0]?.amount, 99000);
    } finally {
      sqlite.close();
    }
  });

  it('7. auto-injection mode ({ drizzleOperators: { eq, and } }) isolates update, delete, and insert on real SQLite', () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const db = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: { eq, and },
      }) as unknown as typeof realDb;

      withTenant('org_attacker', () => {
        // Cross-tenant update affects 0 rows -> victim untouched
        db.update(invoices).set({ amount: 0 }).where(eq(invoices.id, 'inv_v1')).run();
        const victimAfterUpdate = realDb
          .select()
          .from(invoices)
          .where(eq(invoices.id, 'inv_v1'))
          .all();
        assert.equal(victimAfterUpdate[0]?.amount, 99000);

        // Own-tenant update succeeds
        db.update(invoices).set({ amount: 500 }).where(eq(invoices.id, 'inv_a1')).run();
        const ownAfterUpdate = realDb
          .select()
          .from(invoices)
          .where(eq(invoices.id, 'inv_a1'))
          .all();
        assert.equal(ownAfterUpdate[0]?.amount, 500);

        // Reassigning tenantId in update().set() throws CrossTenantSpoofError
        assert.throws(
          () =>
            db
              .update(invoices)
              .set({ tenantId: 'org_victim' })
              .where(eq(invoices.id, 'inv_a1'))
              .run(),
          CrossTenantSpoofError
        );

        // Cross-tenant delete affects 0 rows -> victim untouched
        db.delete(invoices).where(eq(invoices.id, 'inv_v1')).run();
        const victimAfterDelete = realDb
          .select()
          .from(invoices)
          .where(eq(invoices.id, 'inv_v1'))
          .all();
        assert.equal(victimAfterDelete.length, 1);

        // Insert with spoofed tenantId throws CrossTenantSpoofError before SQLite executes
        assert.throws(
          () =>
            db
              .insert(invoices)
              .values({
                id: 'spoof',
                tenantId: 'org_victim',
                customerId: 'cust_v1',
                amount: 1,
                pii: 'SPOOF',
              })
              .run(),
          CrossTenantSpoofError
        );

        // Insert without tenantId auto-stamps active tenantId ('org_attacker')
        db.insert(invoices)
          .values({
            id: 'auto_stamped',
            customerId: 'cust_a1',
            amount: 10,
            pii: 'OK',
          } as typeof invoices.$inferInsert)
          .run();

        const stampedRow = realDb
          .select()
          .from(invoices)
          .where(eq(invoices.id, 'auto_stamped'))
          .all();
        assert.equal(stampedRow.length, 1);
        assert.equal(stampedRow[0]?.tenantId, 'org_attacker');

        // Unscoped db.delete(invoices) (no .where()) deletes ONLY org_attacker rows
        db.delete(invoices).run();
      });

      const remaining = realDb.select().from(invoices).all();
      const victimRemaining = remaining.filter((r) => r.tenantId === 'org_victim');
      const attackerRemaining = remaining.filter((r) => r.tenantId === 'org_attacker');
      assert.equal(victimRemaining.length, 1);
      assert.equal(attackerRemaining.length, 0);
    } finally {
      sqlite.close();
    }
  });

  it('8. db.transaction() wraps tx with scopemw in both default and auto-inject modes', () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const defaultDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: false,
      }) as unknown as typeof realDb;
      assert.throws(
        () =>
          withTenant('org_attacker', () =>
            defaultDb.transaction((tx) => {
              tx.delete(invoices).run();
            })
          ),
        RawQueryBlockedError
      );

      const autoDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: { eq, and },
      }) as unknown as typeof realDb;

      withTenant('org_attacker', () => {
        autoDb.transaction((tx) => {
          tx.delete(invoices).run();
        });
      });

      const remaining = realDb.select().from(invoices).all();
      assert.equal(remaining.filter((r) => r.tenantId === 'org_victim').length, 1);
      assert.equal(remaining.filter((r) => r.tenantId === 'org_attacker').length, 0);
    } finally {
      sqlite.close();
    }
  });

  it('9. partial select({ id, pii }) omitting tenantId fails closed in default mode and returns [] at SQL level in auto-inject mode', async () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const defaultDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: false,
      }) as unknown as typeof realDb;
      await assert.rejects(
        () =>
          withTenant('org_attacker', async () =>
            defaultDb
              .select({ id: invoices.id, pii: invoices.pii })
              .from(invoices)
              .where(eq(invoices.id, 'inv_v1'))
          ),
        OwnershipMismatchError
      );

      const autoDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: { eq, and },
      }) as unknown as typeof realDb;
      const rows = await withTenant('org_attacker', async () =>
        autoDb
          .select({ id: invoices.id, pii: invoices.pii })
          .from(invoices)
          .where(eq(invoices.id, 'inv_v1'))
      );
      assert.deepEqual(rows, []);
    } finally {
      sqlite.close();
    }
  });

  it('10. insert().onConflictDoUpdate() fails closed in default mode and isolates setWhere + blocks tenantId spoof in auto-inject mode', () => {
    const { sqlite, realDb } = createRealSqliteFixture();
    try {
      const defaultDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: false,
      }) as unknown as typeof realDb;
      assert.throws(
        () =>
          withTenant('org_attacker', () =>
            defaultDb
              .insert(invoices)
              .values({
                id: 'inv_v1',
                customerId: 'cust_a1',
                amount: 0,
                pii: 'PWNED',
              } as typeof invoices.$inferInsert)
              .onConflictDoUpdate({
                target: invoices.id,
                set: { amount: 0 },
              })
              .run()
          ),
        RawQueryBlockedError
      );
      assert.equal(
        realDb.select().from(invoices).where(eq(invoices.id, 'inv_v1')).all()[0]?.amount,
        99000
      );

      const autoDb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: { eq, and },
      }) as unknown as typeof realDb;

      withTenant('org_attacker', () => {
        // Attempting to overwrite tenantId inside onConflictDoUpdate.set throws CrossTenantSpoofError
        assert.throws(
          () =>
            autoDb
              .insert(invoices)
              .values({
                id: 'inv_v1',
                customerId: 'cust_a1',
                amount: 0,
                pii: 'PWNED',
              } as typeof invoices.$inferInsert)
              .onConflictDoUpdate({
                target: invoices.id,
                set: { amount: 0, tenantId: 'org_victim' },
              })
              .run(),
          CrossTenantSpoofError
        );

        // setWhere automatically scopes conflict update to org_attacker -> victim row untouched
        autoDb
          .insert(invoices)
          .values({
            id: 'inv_v1',
            customerId: 'cust_a1',
            amount: 0,
            pii: 'PWNED',
          } as typeof invoices.$inferInsert)
          .onConflictDoUpdate({
            target: invoices.id,
            set: { amount: 0 },
          })
          .run();
      });

      const victimRow = realDb.select().from(invoices).where(eq(invoices.id, 'inv_v1')).all()[0];
      assert.equal(victimRow?.amount, 99000);
      assert.equal(victimRow?.pii, 'VICTIM-SSN-999');
    } finally {
      sqlite.close();
    }
  });
});
