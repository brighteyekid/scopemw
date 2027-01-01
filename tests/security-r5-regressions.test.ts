import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { and, eq } from 'drizzle-orm';
import {
  withTenant,
  withScope,
  unsafeBypass,
  scopePrisma,
  withPrismaRls,
  createScopedDrizzle,
  inspectWhereForSpoofing,
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
  RawQueryBlockedError,
  type ViolationEvent,
} from '../src/index.js';

const sqliteInvoices = sqliteTable('r5_invoices', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  amount: integer('amount').notNull(),
});

function createPrismaRlsTraceMock() {
  const trace: string[] = [];

  const createClient = (label: 'root' | 'tx') => {
    let queryHandler: any = null;
    const client: any = {
      $extends(ext: any) {
        queryHandler = ext?.query?.$allModels?.$allOperations ?? null;
        const wrapped: any = {
          invoice: {
            findUnique: (args: any) =>
              queryHandler({
                model: 'Invoice',
                operation: 'findUnique',
                args,
                query: async (qArgs: any) => {
                  trace.push(`${label}:invoice.findUnique`);
                  return { id: qArgs.where?.id ?? 'inv_1', tenantId: 'org_a', amount: 100 };
                },
              }),
            findFirst: (args: any) =>
              queryHandler({
                model: 'Invoice',
                operation: 'findFirst',
                args,
                query: async () => {
                  trace.push(`${label}:invoice.findFirst`);
                  return { id: 'inv_1', tenantId: 'org_a', amount: 100 };
                },
              }),
            update: (args: any) =>
              queryHandler({
                model: 'Invoice',
                operation: 'update',
                args,
                query: async (qArgs: any) => {
                  trace.push(`${label}:invoice.update`);
                  return qArgs;
                },
              }),
          },
          plan: {
            findMany: (args: any) =>
              queryHandler({
                model: 'Plan',
                operation: 'findMany',
                args,
                query: async (qArgs: any) => {
                  trace.push(`${label}:plan.findMany`);
                  return qArgs;
                },
              }),
            update: (args: any) =>
              queryHandler({
                model: 'Plan',
                operation: 'update',
                args,
                query: async (qArgs: any) => {
                  trace.push(`${label}:plan.update`);
                  return qArgs;
                },
              }),
          },
          $queryRawTyped: async (typedSql: unknown) => {
            const rawHandler = ext?.query?.$allOperations;
            const run = async (a: unknown) => {
              trace.push(`${label}:$queryRawTyped`);
              return [a];
            };
            return rawHandler
              ? rawHandler({ operation: '$queryRawTyped', args: typedSql, query: run })
              : run(typedSql);
          },
          $runCommandRaw: async (cmd: unknown) => {
            const rawHandler = ext?.query?.$allOperations;
            const run = async (a: unknown) => {
              trace.push(`${label}:$runCommandRaw`);
              return a;
            };
            return rawHandler
              ? rawHandler({ operation: '$runCommandRaw', args: cmd, query: run })
              : run(cmd);
          },
          $executeRaw: async () => {
            trace.push(`${label}:$executeRaw`);
            return 1;
          },
          $transaction: async (cb: (tx: any) => Promise<any>) => {
            trace.push(`${label}:$transaction`);
            const txRaw = createClient('tx');
            const txWrapped = txRaw.$extends(ext);
            return cb(txWrapped);
          },
        };
        return wrapped;
      },
      invoice: {
        findFirst: async () => {
          trace.push(`${label}-UNWRAPPED:invoice.findFirst`);
          return { id: 'inv_1', tenantId: 'org_a', amount: 100 };
        },
      },
      $executeRaw: async () => {
        trace.push(`${label}-UNWRAPPED:$executeRaw`);
        return 1;
      },
    };
    return client;
  };

  return { root: createClient('root'), trace };
}

describe('FIX_R5 Security Regressions', () => {
  it('1. withPrismaRls findUnique stays on active tx and never escapes to root prisma', async () => {
    const { root, trace } = createPrismaRlsTraceMock();
    const guardedDb = scopePrisma(root, {
      uniqueStrategy: 'downgrade',
    });

    const row = await withTenant('org_a', () =>
      withPrismaRls(guardedDb, async (tx: any) => {
        return tx.invoice.findUnique({ where: { id: 'inv_1' } });
      })
    );

    assert.equal(row.id, 'inv_1');
    assert.ok(
      trace.includes('tx:invoice.findUnique'),
      `Expected tx:invoice.findUnique in trace: ${trace.join(', ')}`
    );
    assert.ok(
      !trace.some((entry) => entry.startsWith('root-UNWRAPPED:')),
      `findUnique escaped to root prisma: ${trace.join(', ')}`
    );
  });

  it('2. Excluded model Plan scopes relation filter oracles and nested relation writes', async () => {
    const { root } = createPrismaRlsTraceMock();
    const guardedDb = scopePrisma(root, {
      excludeModels: ['Plan'],
      relationMap: {
        invoices: { model: 'Invoice', kind: 'many' },
      },
    });

    await withTenant('org_attacker', async () => {
      const findArgs = await guardedDb.plan.findMany({
        where: { invoices: { some: { amount: { gt: 10000 } } } },
      });
      assert.deepEqual(findArgs.where.invoices.some, {
        AND: [{ amount: { gt: 10000 } }, { tenantId: 'org_attacker' }],
      });

      await assert.rejects(
        () =>
          guardedDb.plan.findMany({
            where: { invoices: { some: { tenantId: 'org_victim' } } },
          }),
        CrossTenantSpoofError
      );

      const updateArgs = await guardedDb.plan.update({
        where: { id: 'plan_pro' },
        data: { invoices: { deleteMany: {} } },
      });
      assert.deepEqual(updateArgs.data.invoices.deleteMany, {
        tenantId: 'org_attacker',
      });

      await assert.rejects(
        () =>
          guardedDb.plan.update({
            where: { id: 'plan_pro' },
            data: { invoices: { deleteMany: { tenantId: 'org_victim' } } },
          }),
        CrossTenantSpoofError
      );
    });
  });

  it('3. Flat to-one nested update throws CrossTenantSpoofError on spoofed tenantId', async () => {
    const { root } = createPrismaRlsTraceMock();
    const guardedDb = scopePrisma(root, {});

    await withTenant('org_attacker', async () => {
      await assert.rejects(
        () =>
          guardedDb.invoice.update({
            where: { id: 'inv_1' },
            data: {
              customer: {
                update: { name: 'x', tenantId: 'org_victim' },
              },
            },
          }),
        CrossTenantSpoofError
      );

      const cleanArgs = await guardedDb.invoice.update({
        where: { id: 'inv_1' },
        data: {
          customer: {
            update: { name: 'safe-name' },
          },
        },
      });
      assert.equal(cleanArgs.data.customer.update.name, 'safe-name');
    });
  });

  it('4a. Drizzle db.query.* fails closed without context and enforces OwnershipMismatchError on cross-tenant/missing tenantId rows', async () => {
    const fakeDrizzle: any = {
      query: {
        invoices: {
          findMany: async (opts?: { mode?: string }) => {
            if (opts?.mode === 'victim') {
              return [{ id: 'inv_v', tenantId: 'org_victim', amount: 500 }];
            }
            if (opts?.mode === 'missingField') {
              return [{ id: 'inv_m', amount: 500 }];
            }
            return [{ id: 'inv_a', tenantId: 'org_a', amount: 100 }];
          },
          findFirst: async (opts?: { mode?: string }) => {
            if (opts?.mode === 'victim') {
              return { id: 'inv_v', tenantId: 'org_victim', amount: 500 };
            }
            return { id: 'inv_a', tenantId: 'org_a', amount: 100 };
          },
        },
      },
    };

    const db = createScopedDrizzle(fakeDrizzle, { tenantField: 'tenantId' });

    assert.throws(() => db.query.invoices.findMany(), MissingScopeContextError);

    await withTenant('org_a', async () => {
      const own = await db.query.invoices.findMany();
      assert.equal(own.length, 1);
      assert.equal(own[0].id, 'inv_a');

      await assert.rejects(
        () => db.query.invoices.findMany({ mode: 'victim' }),
        OwnershipMismatchError
      );

      await assert.rejects(
        () => db.query.invoices.findMany({ mode: 'missingField' }),
        OwnershipMismatchError
      );

      await assert.rejects(
        () => db.query.invoices.findFirst({ mode: 'victim' }),
        OwnershipMismatchError
      );
    });
  });

  it('4b. Drizzle .prepare().run() injects tenant WHERE on real SQLite & db.scoped(table).eq() returns genuine Drizzle SQL', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE r5_invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
      INSERT INTO r5_invoices (id, tenant_id, workspace_id, amount) VALUES
        ('inv_a1', 'org_a', 'ws_1', 100),
        ('inv_b1', 'org_b', 'ws_2', 900);
    `);

    const rawDb = drizzle(sqlite);
    const db: any = createScopedDrizzle(rawDb as any, {
      tenantField: 'tenantId',
      drizzleOperators: { eq, and },
    });

    await withTenant('org_a', async () => {
      // db.scoped(table).eq() returns genuine Drizzle SQL usable in .where()
      const scopedRows = db
        .select()
        .from(sqliteInvoices)
        .where(db.scoped(sqliteInvoices).eq() as any)
        .all();
      assert.equal(scopedRows.length, 1);
      assert.equal(scopedRows[0].id, 'inv_a1');

      // .prepare().run() must inject tenant WHERE and preserve victim rows
      db.delete(sqliteInvoices).prepare().run();
    });

    const remaining = sqlite.prepare('SELECT id, tenant_id FROM r5_invoices').all() as Array<{
      id: string;
      tenant_id: string;
    }>;
    assert.deepEqual(remaining, [{ id: 'inv_b1', tenant_id: 'org_b' }]);
    sqlite.close();
  });

  it('5. $queryRawTyped and $runCommandRaw throw RawQueryBlockedError unless inside unsafeBypass', async () => {
    const { root } = createPrismaRlsTraceMock();
    const guardedDb = scopePrisma(root, {});

    await withTenant('org_a', async () => {
      await assert.rejects(
        () => guardedDb.$queryRawTyped({ sql: 'SELECT 1' }),
        RawQueryBlockedError
      );
      await assert.rejects(() => guardedDb.$runCommandRaw({ ping: 1 }), RawQueryBlockedError);

      const res1 = await unsafeBypass(
        { reason: 'admin typed sql diagnostic', actor: 'ops@test.com' },
        () => guardedDb.$queryRawTyped({ sql: 'SELECT 1' })
      );
      assert.ok(Array.isArray(res1));

      const res2 = await unsafeBypass(
        { reason: 'admin mongo ping diagnostic', actor: 'ops@test.com' },
        () => guardedDb.$runCommandRaw({ ping: 1 })
      );
      assert.deepEqual(res2, { ping: 1 });
    });
  });

  it('6. secondaryTenantField fails closed when secondaryTenantId is omitted or whitespace-only', async () => {
    const { root } = createPrismaRlsTraceMock();
    const guardedPrisma = scopePrisma(root, {
      secondaryTenantField: 'workspaceId',
    });

    await withTenant('org_a', async () => {
      await assert.rejects(
        () => guardedPrisma.invoice.findFirst({ where: {} }),
        MissingScopeContextError
      );
    });

    await withScope({ tenantId: 'org_a', secondaryTenantId: '   ' }, async () => {
      await assert.rejects(
        () => guardedPrisma.invoice.findFirst({ where: {} }),
        MissingScopeContextError
      );
    });

    await withScope({ tenantId: 'org_a', secondaryTenantId: 'ws_1' }, async () => {
      const res = await guardedPrisma.invoice.findFirst({ where: {} });
      assert.equal(res.id, 'inv_1');
    });

    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE r5_invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
    `);
    const guardedDrizzle: any = createScopedDrizzle(drizzle(sqlite) as any, {
      tenantField: 'tenantId',
      secondaryTenantField: 'workspaceId',
      drizzleOperators: { eq, and },
    });

    await withTenant('org_a', async () => {
      assert.throws(() => guardedDrizzle.select().from(sqliteInvoices), MissingScopeContextError);
      assert.throws(() => guardedDrizzle.scoped(sqliteInvoices), MissingScopeContextError);
    });

    await withScope({ tenantId: 'org_a', secondaryTenantId: '   ' }, async () => {
      assert.throws(() => guardedDrizzle.select().from(sqliteInvoices), MissingScopeContextError);
    });
    sqlite.close();
  });

  it('7. shadow mode is strictly observe-only for Prisma include/select and logs Drizzle update.set() spoofs', async () => {
    const violations: ViolationEvent[] = [];
    let capturedArgs: any = null;
    const rawPrisma: any = {
      $extends(ext: any) {
        const op = ext.query.$allModels.$allOperations;
        return {
          customer: {
            findMany: (args: any) =>
              op({
                model: 'Customer',
                operation: 'findMany',
                args,
                query: async (qArgs: any) => {
                  capturedArgs = qArgs;
                  return [{ id: 'c_1', tenantId: 'org_a', invoices: [] }];
                },
              }),
          },
          invoice: {
            findUnique: (args: any) =>
              op({
                model: 'Invoice',
                operation: 'findUnique',
                args,
                query: async (qArgs: any) => {
                  capturedArgs = qArgs;
                  return { id: 'inv_1', amount: 100 };
                },
              }),
          },
        };
      },
    };

    const shadowPrisma = scopePrisma(rawPrisma, {
      mode: 'shadow',
      uniqueStrategy: 'post-check',
      relationMap: {
        invoices: { model: 'Invoice', kind: 'many' },
        customer: { model: 'Customer', kind: 'one' },
      },
      onViolation: (e) => violations.push(e),
    });

    await withTenant('org_a', async () => {
      await shadowPrisma.customer.findMany({
        include: { invoices: true },
      });
      // Must NOT rewrite include.invoices: true in shadow mode
      assert.equal(capturedArgs.include.invoices, true);

      await shadowPrisma.invoice.findUnique({
        where: { id: 'inv_1' },
        select: { id: true, customer: { select: { name: true } } },
      });
      // Must NOT inject tenantId into top-level select or nested kind:'one' select in shadow mode
      assert.equal(capturedArgs.select.tenantId, undefined);
      assert.equal(capturedArgs.select.customer.select.tenantId, undefined);
    });

    // Drizzle shadow mode update.set() spoof telemetry
    const drizzleViolations: ViolationEvent[] = [];
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE r5_invoices (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
      INSERT INTO r5_invoices VALUES ('inv_1', 'org_a', 'ws_1', 100);
    `);

    const shadowDrizzle: any = createScopedDrizzle(drizzle(sqlite) as any, {
      mode: 'shadow',
      tenantField: 'tenantId',
      onViolation: (e: ViolationEvent) => drizzleViolations.push(e),
    });

    await withTenant('org_a', async () => {
      shadowDrizzle
        .update(sqliteInvoices)
        .set({ tenantId: 'org_victim', amount: 200 })
        .where(eq(sqliteInvoices.id, 'inv_1'))
        .run();
    });

    assert.ok(
      drizzleViolations.some((v) => v.code === 'CROSS_TENANT_SPOOF'),
      `Expected CROSS_TENANT_SPOOF violation in Drizzle shadow mode, got: ${JSON.stringify(drizzleViolations)}`
    );
    sqlite.close();
  });

  it('8. Shared object { AND: [shared, { NOT: shared }] } throws CrossTenantSpoofError', async () => {
    const shared = { tenantId: 'org_a' };
    const where = { AND: [shared, { NOT: shared }] };
    const result = inspectWhereForSpoofing(where, 'tenantId', 'org_a');
    assert.equal(result.spoofed, true);

    const { root } = createPrismaRlsTraceMock();
    const guardedDb = scopePrisma(root, {});
    await withTenant('org_a', async () => {
      await assert.rejects(() => guardedDb.invoice.findFirst({ where }), CrossTenantSpoofError);
    });
  });
});
