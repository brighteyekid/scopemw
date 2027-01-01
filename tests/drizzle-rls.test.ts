import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
  RawQueryBlockedError,
} from '../src/errors.js';
import {
  createScopedDrizzle,
  unsafeBypass,
  withDrizzleRls,
  withTenant,
} from '../src/adapters/drizzle.js';
import type { BypassMeta, DrizzleLikeDb, ViolationEvent } from '../src/types.js';

function createMockDrizzle(rowsToReturn: unknown[] = [{ id: '1', tenantId: 'org_a' }]) {
  const executed: unknown[] = [];

  const makeThenableBuilder = () => {
    const builder = {
      from: () => builder,
      where: () => builder,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(rowsToReturn).then(resolve, reject),
    };
    return builder;
  };

  const db: DrizzleLikeDb & { executed: unknown[] } = {
    executed,
    select: () => makeThenableBuilder(),
    selectDistinct: () => makeThenableBuilder(),
    insert: () => ({ values: (v: unknown) => v }),
    update: () => ({ set: () => true }),
    delete: () => ({ where: () => true }),
    execute: async (q: unknown) => {
      executed.push(q);
      return { rows: [] };
    },
    transaction: async <T>(fn: (tx: DrizzleLikeDb) => Promise<T>): Promise<T> => {
      return fn(db);
    },
  };

  return db;
}

describe('Drizzle adapter & Postgres RLS', () => {
  it('fails closed on select/insert/update/delete outside tenant context', () => {
    const db = createScopedDrizzle(createMockDrizzle());
    assert.throws(() => db.select?.(), MissingScopeContextError);
    assert.throws(() => db.insert?.(), MissingScopeContextError);
    assert.throws(() => db.update?.(), MissingScopeContextError);
    assert.throws(() => db.delete?.(), MissingScopeContextError);
    assert.throws(() => db.scoped('invoices'), MissingScopeContextError);
  });

  it('FIX-07: automatically verifies rows resolved from db.select().from(table) via assertOwnership', async () => {
    const leakedDb = createScopedDrizzle(
      createMockDrizzle([
        { id: '1', tenantId: 'org_a' },
        { id: '2', tenantId: 'org_victim' },
      ])
    );

    await assert.rejects(
      () =>
        withTenant('org_a', async () => {
          const builder = leakedDb.select?.() as { from: (t: string) => Promise<unknown> };
          return builder.from('invoices');
        }),
      OwnershipMismatchError
    );

    const safeDb = createScopedDrizzle(createMockDrizzle([{ id: '1', tenantId: 'org_a' }]));
    const rows = await withTenant('org_a', async () => {
      const builder = safeDb.select?.() as { from: (t: string) => Promise<unknown> };
      return builder.from('invoices');
    });
    assert.deepEqual(rows, [{ id: '1', tenantId: 'org_a' }]);
  });

  it('FIX-05: blocks raw db.execute() unless inside unsafeBypass() and fires config.onBypass', async () => {
    const raw = createMockDrizzle();
    const audited: BypassMeta[] = [];
    const db = createScopedDrizzle(raw, { onBypass: (m) => audited.push(m) });

    assert.throws(
      () => withTenant('org_a', () => db.execute?.('SELECT * FROM invoices')),
      RawQueryBlockedError
    );

    await unsafeBypass({ reason: 'reindex billing view', actor: 'ops:cron' }, async () => {
      await db.execute?.('REFRESH MATERIALIZED VIEW billing_summary');
    });
    assert.equal(raw.executed.length, 1);
    assert.equal(audited.length, 1);
    assert.equal(audited[0]?.actor, 'ops:cron');
  });

  it('provides db.scoped(table) with spoof-checked where, stamped insert, and assertRows', () => {
    const db = createScopedDrizzle(createMockDrizzle());

    withTenant('org_a', () => {
      const invoices = db.scoped('invoices');

      assert.deepEqual(invoices.where({ status: 'OPEN' }), {
        AND: [{ status: 'OPEN' }, { tenantId: 'org_a' }],
      });

      assert.throws(() => invoices.where({ tenantId: 'org_victim' }), CrossTenantSpoofError);

      assert.deepEqual(invoices.insert({ amount: 250 }), {
        amount: 250,
        tenantId: 'org_a',
      });

      assert.throws(
        () => invoices.insert({ amount: 250, tenantId: 'org_victim' }),
        CrossTenantSpoofError
      );

      assert.throws(
        () =>
          invoices.assertRows([
            { id: '1', tenantId: 'org_a' },
            { id: '2', tenantId: 'org_victim' },
          ]),
        OwnershipMismatchError
      );
    });
  });

  it('logs violations without throwing in shadow mode', () => {
    const violations: ViolationEvent[] = [];
    const db = createScopedDrizzle(createMockDrizzle(), {
      mode: 'shadow',
      onViolation: (e) => violations.push(e),
    });

    (db.select?.() as { from: (t: string) => unknown }).from('invoices');
    assert.equal(violations.length, 1);
    assert.equal(violations[0]?.code, 'MISSING_CONTEXT');
  });

  it('FIX-07: withDrizzleRls supports sqlTag, explicit driver:"pg", and rejects invalid settingName', async () => {
    const raw = createMockDrizzle();

    // Missing context fails closed
    await assert.rejects(
      () => withDrizzleRls(raw, async () => 'nope', { driver: 'pg' }),
      MissingScopeContextError
    );

    // Invalid settingName (SQLi attempt) rejected
    await assert.rejects(
      () =>
        withTenant('org_a', () =>
          withDrizzleRls(raw, async () => 'nope', {
            settingName: "app.tenant'; DROP TABLE users; --",
            driver: 'pg',
          })
        ),
      /Invalid PostgreSQL RLS setting name/
    );

    // Built-in settings such as `role` would change privileges instead of carrying a tenant
    for (const settingName of [
      'role',
      'search_path',
      'app.a.b',
      'app.',
      '.tenant',
      'app.tenant\n',
    ]) {
      await assert.rejects(
        () =>
          withTenant('org_a', () =>
            withDrizzleRls(raw, async () => 'nope', { settingName, driver: 'pg' })
          ),
        /Invalid PostgreSQL RLS setting name/,
        settingName
      );
    }

    // A configured secondary setting without a value fails closed
    await assert.rejects(
      () =>
        withTenant('org_a', () =>
          withDrizzleRls(raw, async () => 'nope', {
            secondarySettingName: 'app.workspace',
            driver: 'pg',
          })
        ),
      MissingScopeContextError
    );
    assert.equal(raw.executed.length, 0);

    // Without options the installed drizzle-orm `sql` tag builds a parameterized statement
    await withTenant("org'; DROP TABLE users; --", () => withDrizzleRls(raw, async () => 'ok'));
    const auto = raw.executed.pop() as { queryChunks: unknown[] };
    assert.ok(auto.queryChunks.includes("org'; DROP TABLE users; --"));

    // Drizzle sqlTag constructs genuine tagged SQL object
    const mockSqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => ({
      __drizzleSql: true,
      strings: Array.from(strings),
      values,
    });

    await withTenant('org_rls_42', () =>
      withDrizzleRls(
        raw,
        async (tx) => {
          await tx.execute?.('SELECT 1');
        },
        { sqlTag: mockSqlTag }
      )
    );

    assert.deepEqual(raw.executed[0], {
      __drizzleSql: true,
      strings: ['SELECT set_config(', ', ', ', true)'],
      values: ['app.current_tenant_id', 'org_rls_42'],
    });
  });

  it('FIX-R2-01: withDrizzleRls works on a guarded Drizzle client and tx without self-blocking or firing onBypass, while still blocking raw execute inside fn(tx)', async () => {
    const raw = createMockDrizzle([{ id: '1', tenantId: 'org_rls_99' }]);
    const bypassEvents: BypassMeta[] = [];

    const guardedDb = createScopedDrizzle(
      {
        ...raw,
        transaction: async <T>(fn: (tx: DrizzleLikeDb) => Promise<T>): Promise<T> => {
          const guardedTx = createScopedDrizzle(raw, {
            onBypass: (m) => bypassEvents.push(m),
          });
          return fn(guardedTx);
        },
      },
      { onBypass: (m) => bypassEvents.push(m) }
    );

    const mockSqlTag = (strings: TemplateStringsArray, ...values: unknown[]) => ({
      __drizzleSql: true,
      strings: Array.from(strings),
      values,
    });

    await withTenant('org_rls_99', () =>
      withDrizzleRls(
        guardedDb,
        async (tx) => {
          const builder = tx.select?.() as { from: (t: string) => Promise<unknown> };
          const rows = await builder.from('invoices');
          assert.deepEqual(rows, [{ id: '1', tenantId: 'org_rls_99' }]);

          // Raw execute inside user callback MUST still be blocked
          assert.throws(() => tx.execute?.('SELECT * FROM invoices'), RawQueryBlockedError);
        },
        { sqlTag: mockSqlTag }
      )
    );

    assert.equal(bypassEvents.length, 0);
    assert.deepEqual(raw.executed, [
      {
        __drizzleSql: true,
        strings: ['SELECT set_config(', ', ', ', true)'],
        values: ['app.current_tenant_id', 'org_rls_99'],
      },
    ]);
  });
});
