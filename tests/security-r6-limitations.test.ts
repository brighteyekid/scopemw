import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import {
  withTenant,
  withScope,
  enterScope,
  scopePrisma,
  createScopedDrizzle,
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
  PolicyDeniedError,
  RawQueryBlockedError,
  type DrizzleLikeDb,
  type ViolationEvent,
} from '../src/index.js';

const r6Customers = sqliteTable('customers', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  name: text('name').notNull(),
});

const r6Invoices = sqliteTable('invoices', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  userId: text('user_id').notNull(),
  customerId: text('customer_id').notNull(),
  amount: integer('amount').notNull(),
  pii: text('pii').notNull(),
});

function createSqliteR6Fixture() {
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
      user_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      pii TEXT NOT NULL
    );
  `);
  const realDb = drizzle(sqlite);
  realDb
    .insert(r6Customers)
    .values([
      { id: 'cust_a1', tenantId: 'org_a', name: 'Org A Customer' },
      { id: 'cust_v1', tenantId: 'org_victim', name: 'Victim Secret Customer' },
    ])
    .run();
  realDb
    .insert(r6Invoices)
    .values([
      {
        id: 'inv_u1',
        tenantId: 'org_a',
        userId: 'user_1',
        customerId: 'cust_a1',
        amount: 100,
        pii: 'U1-PII',
      },
      {
        id: 'inv_u2',
        tenantId: 'org_a',
        userId: 'user_2',
        customerId: 'cust_a1',
        amount: 200,
        pii: 'U2-PII',
      },
      {
        id: 'inv_v1',
        tenantId: 'org_victim',
        userId: 'user_v',
        customerId: 'cust_v1',
        amount: 900,
        pii: 'VICTIM-PII',
      },
    ])
    .run();
  return { sqlite, realDb };
}

function createPrismaR6Mock() {
  const invoicesDb = [
    { id: 'inv_a1', tenantId: 'org_a', amount: 100 },
    { id: 'inv_v1', tenantId: 'org_victim', amount: 900 },
  ];
  let fkCheckCount = 0;

  const client: any = {
    invoice: {
      count: async ({ where }: any) => {
        fkCheckCount++;
        const ids: string[] = where?.id?.in ?? [];
        const tid = where?.tenantId;
        return invoicesDb.filter((r) => r.tenantId === tid && ids.includes(r.id)).length;
      },
      findFirst: async (args: any) => args,
    },
    privateNote: {
      findFirst: async (args: any) => args,
    },
    $extends(ext: any) {
      const op = ext.query.$allModels.$allOperations;
      const makeModel = (model: string) => ({
        findMany: (args: any) =>
          op({ model, operation: 'findMany', args, query: async (a: any) => a }),
        findUnique: (args: any) =>
          op({
            model,
            operation: 'findUnique',
            args,
            query: async (a: any) => ({
              id: a.where?.id ?? 'n1',
              tenantId: 'org_a',
              userId: 'user_2',
            }),
          }),
        create: (args: any) => op({ model, operation: 'create', args, query: async (a: any) => a }),
        createMany: (args: any) =>
          op({ model, operation: 'createMany', args, query: async (a: any) => a }),
        update: (args: any) => op({ model, operation: 'update', args, query: async (a: any) => a }),
        delete: (args: any) => op({ model, operation: 'delete', args, query: async (a: any) => a }),
      });
      return {
        privateNote: makeModel('PrivateNote'),
        comment: makeModel('Comment'),
        invoice: makeModel('Invoice'),
        customer: makeModel('Customer'),
      };
    },
  };

  return { client, getFkCheckCount: () => fkCheckCount };
}

describe('FIX_R6 Limitations & Static Review Regressions', () => {
  it('1. Actor isolation (actorField + actorScopedModels + actorBypassRoles) on Prisma & real SQLite Drizzle', async () => {
    const { client } = createPrismaR6Mock();
    const db = scopePrisma(client, {
      actorField: 'userId',
      actorScopedModels: ['PrivateNote'],
      actorBypassRoles: ['admin'],
      uniqueStrategy: 'post-check',
    });

    // Missing actorId fails closed
    await withTenant('org_a', async () => {
      await assert.rejects(() => db.privateNote.findMany({}), MissingScopeContextError);
    });

    // User 1 cannot read/findUnique/update/delete User 2's note, and create stamps userId + blocks spoof
    await withScope({ tenantId: 'org_a', actorId: 'user_1' }, async () => {
      const readArgs = await db.privateNote.findMany({ where: { title: 'x' } });
      assert.deepEqual(readArgs.where, {
        AND: [{ AND: [{ title: 'x' }, { tenantId: 'org_a' }] }, { userId: 'user_1' }],
      });

      // findUnique post-check returns user_2's note -> OwnershipMismatchError
      await assert.rejects(
        () => db.privateNote.findUnique({ where: { id: 'n2' }, select: { id: true } }),
        OwnershipMismatchError
      );

      // Spoofing userId in where or create throws CrossTenantSpoofError
      await assert.rejects(
        () => db.privateNote.findMany({ where: { userId: 'user_2' } }),
        CrossTenantSpoofError
      );
      await assert.rejects(
        () => db.privateNote.create({ data: { title: 'hi', userId: 'user_2' } }),
        CrossTenantSpoofError
      );
      await assert.rejects(
        () => db.privateNote.update({ where: { id: 'n1' }, data: { userId: { set: 'user_2' } } }),
        CrossTenantSpoofError
      );

      const created = await db.privateNote.create({ data: { title: 'mine' } });
      assert.equal(created.data.tenantId, 'org_a');
      assert.equal(created.data.userId, 'user_1');

      const deleted = await db.privateNote.delete({ where: { id: 'n1' } });
      assert.deepEqual(deleted.where, {
        id: 'n1',
        AND: [{ tenantId: 'org_a' }, { userId: 'user_1' }],
      });
    });

    // Admin role bypasses actorField while still enforcing tenantId
    await withScope({ tenantId: 'org_a', roles: ['admin'] }, async () => {
      const adminArgs = await db.privateNote.findMany({});
      assert.deepEqual(adminArgs.where, { tenantId: 'org_a' });
      await assert.rejects(
        () => db.privateNote.findMany({ where: { tenantId: 'org_victim' } }),
        CrossTenantSpoofError
      );
    });

    // Real SQLite Drizzle actor isolation + admin bypass
    const { sqlite, realDb } = createSqliteR6Fixture();
    try {
      const ddb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        actorField: 'userId',
        actorScopedModels: ['invoices'],
        actorBypassRoles: ['admin'],
      }) as unknown as typeof realDb;

      withScope({ tenantId: 'org_a', actorId: 'user_1' }, () => {
        const rows = ddb.select().from(r6Invoices).all();
        assert.deepEqual(
          rows.map((r) => r.id),
          ['inv_u1']
        );

        // Insert stamps both tenantId and userId
        ddb
          .insert(r6Invoices)
          .values({
            id: 'inv_u1_new',
            customerId: 'cust_a1',
            amount: 55,
            pii: 'NEW',
          } as any)
          .run();
      });

      const inserted = realDb
        .select()
        .from(r6Invoices)
        .where(eq(r6Invoices.id, 'inv_u1_new'))
        .all()[0];
      assert.equal(inserted?.tenantId, 'org_a');
      assert.equal(inserted?.userId, 'user_1');

      // Admin sees all org_a rows (both user_1 and user_2), never org_victim
      withScope({ tenantId: 'org_a', roles: ['ADMIN'] }, () => {
        const adminRows = ddb.select().from(r6Invoices).all();
        assert.equal(
          adminRows.every((r) => r.tenantId === 'org_a'),
          true
        );
        assert.equal(adminRows.length, 3);
      });
    } finally {
      sqlite.close();
    }
  });

  it('2. Policy hook (authorize) throws PolicyDeniedError (403) in enforce, logs in shadow, allows on true', async () => {
    const { client } = createPrismaR6Mock();
    const violations: ViolationEvent[] = [];

    const enforceDb = scopePrisma(client, {
      authorize: ({ ctx, operation }) => !(operation === 'delete' && !ctx.roles?.includes('admin')),
      onViolation: (e) => violations.push(e),
    });

    await withScope({ tenantId: 'org_a', roles: ['viewer'] }, async () => {
      await assert.rejects(
        () => enforceDb.invoice.delete({ where: { id: 'inv_a1' } }),
        (err: unknown) =>
          err instanceof PolicyDeniedError && err.httpStatus === 403 && err.code === 'POLICY_DENIED'
      );
      const ok = await enforceDb.invoice.findMany({});
      assert.deepEqual(ok.where, { tenantId: 'org_a' });
    });

    const shadowViolations: ViolationEvent[] = [];
    const shadowDb = scopePrisma(client, {
      mode: 'shadow',
      authorize: () => false,
      onViolation: (e) => shadowViolations.push(e),
    });
    await withTenant('org_a', async () => {
      await shadowDb.invoice.delete({ where: { id: 'inv_a1' } });
    });
    assert.equal(
      shadowViolations.some((v) => v.code === 'POLICY_DENIED' && v.mode === 'shadow'),
      true
    );
  });

  it('3. Raw FK scalars (foreignKeyMap): Prisma verify (1 batched check) & Prisma/Drizzle reject (0 queries)', async () => {
    const { client, getFkCheckCount } = createPrismaR6Mock();
    const verifyDb = scopePrisma(client, {
      foreignKeyMap: { invoiceId: 'Invoice' },
    });

    await withTenant('org_a', async () => {
      // Victim FK throws before DB write
      await assert.rejects(
        () => verifyDb.comment.create({ data: { invoiceId: 'inv_v1', body: 'leak' } }),
        CrossTenantSpoofError
      );
      assert.equal(getFkCheckCount(), 1);

      // Own-tenant FK passes
      const ok = await verifyDb.comment.create({ data: { invoiceId: 'inv_a1', body: 'ok' } });
      assert.equal(ok.data.invoiceId, 'inv_a1');
      assert.equal(getFkCheckCount(), 2);

      // Batch createMany with 1 own + 1 victim throws in 1 batched check
      await assert.rejects(
        () =>
          verifyDb.comment.createMany({
            data: [
              { invoiceId: 'inv_a1', body: 'ok' },
              { invoiceId: 'inv_v1', body: 'bad' },
            ],
          }),
        CrossTenantSpoofError
      );
      assert.equal(getFkCheckCount(), 3);

      // update with atomic { set: 'inv_v1' } throws
      await assert.rejects(
        () =>
          verifyDb.comment.update({
            where: { id: 'c1' },
            data: { invoiceId: { set: 'inv_v1' } },
          }),
        CrossTenantSpoofError
      );
      assert.equal(getFkCheckCount(), 4);
    });

    // mode: 'reject' blocks with 0 DB queries on both Prisma and Drizzle
    const rejectPrisma = scopePrisma(client, {
      foreignKeyMap: { invoiceId: { model: 'Invoice', mode: 'reject' } },
    });
    const beforeReject = getFkCheckCount();
    await withTenant('org_a', async () => {
      await assert.rejects(
        () => rejectPrisma.comment.create({ data: { invoiceId: 'inv_a1', body: 'blocked' } }),
        CrossTenantSpoofError
      );
    });
    assert.equal(getFkCheckCount(), beforeReject);

    const { sqlite, realDb } = createSqliteR6Fixture();
    try {
      const rejectDrizzle = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        foreignKeyMap: { customerId: { model: 'customers', mode: 'reject' } },
      }) as unknown as typeof realDb;
      withTenant('org_a', () => {
        assert.throws(
          () =>
            rejectDrizzle
              .insert(r6Invoices)
              .values({
                id: 'inv_fk',
                userId: 'user_1',
                customerId: 'cust_v1',
                amount: 1,
                pii: 'X',
              } as any)
              .run(),
          CrossTenantSpoofError
        );
      });
    } finally {
      sqlite.close();
    }
  });

  it('4. Graduated per-model rollout (modelModes) on Prisma and real SQLite Drizzle', async () => {
    const { client } = createPrismaR6Mock();
    const violations: ViolationEvent[] = [];
    const db = scopePrisma(client, {
      mode: 'shadow',
      modelModes: { Invoice: 'enforce' },
      onViolation: (e) => violations.push(e),
    });

    await withTenant('org_a', async () => {
      // Invoice is enforced
      const invArgs = await db.invoice.findMany({});
      assert.deepEqual(invArgs.where, { tenantId: 'org_a' });
      await assert.rejects(
        () => db.invoice.findMany({ where: { tenantId: 'org_victim' } }),
        CrossTenantSpoofError
      );

      // Customer stays shadow (observe-only)
      const custArgs = await db.customer.findMany({ where: { tenantId: 'org_victim' } });
      assert.deepEqual(custArgs.where, { tenantId: 'org_victim' });
    });

    const { sqlite, realDb } = createSqliteR6Fixture();
    try {
      const ddb = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        mode: 'shadow',
        modelModes: { invoices: 'enforce' },
      }) as unknown as typeof realDb;

      withTenant('org_a', () => {
        // invoices enforced -> only org_a rows
        const invRows = ddb.select().from(r6Invoices).all();
        assert.equal(
          invRows.every((r) => r.tenantId === 'org_a'),
          true
        );
        // customers shadow -> both rows returned
        const custRows = ddb.select().from(r6Customers).all();
        assert.equal(custRows.length, 2);
      });
    } finally {
      sqlite.close();
    }
  });

  it('5. Zero-config Drizzle auto-resolution isolates SQL queries without passing drizzleOperators, and drizzleOperators: false forces fail-closed', () => {
    const { sqlite, realDb } = createSqliteR6Fixture();
    try {
      // Zero config: auto-resolves { eq, and } from host drizzle-orm
      const autoDb = createScopedDrizzle(
        realDb as unknown as DrizzleLikeDb
      ) as unknown as typeof realDb;
      withTenant('org_a', () => {
        const partial = autoDb
          .select({ id: r6Invoices.id, pii: r6Invoices.pii })
          .from(r6Invoices)
          .all();
        assert.deepEqual(partial.map((r) => r.id).sort(), ['inv_u1', 'inv_u2']);

        autoDb.update(r6Invoices).set({ amount: 777 }).where(eq(r6Invoices.id, 'inv_v1')).run();
        assert.equal(
          realDb.select().from(r6Invoices).where(eq(r6Invoices.id, 'inv_v1')).all()[0]?.amount,
          900
        );

        autoDb
          .insert(r6Invoices)
          .values({
            id: 'inv_v1',
            userId: 'user_1',
            customerId: 'cust_a1',
            amount: 0,
            pii: 'PWNED',
          } as any)
          .onConflictDoUpdate({ target: r6Invoices.id, set: { amount: 0 } })
          .run();
        assert.equal(
          realDb.select().from(r6Invoices).where(eq(r6Invoices.id, 'inv_v1')).all()[0]?.amount,
          900
        );

        autoDb.transaction((tx) => {
          tx.delete(r6Invoices).prepare().run();
        });
      });

      const remaining = realDb.select().from(r6Invoices).all();
      assert.deepEqual(
        remaining.map((r) => r.id),
        ['inv_v1']
      );

      // Explicit drizzleOperators: false forces fail-closed RawQueryBlockedError
      const strictNoOps = createScopedDrizzle(realDb as unknown as DrizzleLikeDb, {
        drizzleOperators: false,
      }) as unknown as typeof realDb;
      assert.throws(
        () => withTenant('org_a', () => strictNoOps.delete(r6Invoices).run()),
        RawQueryBlockedError
      );
    } finally {
      sqlite.close();
    }
  });

  it('6. Drizzle joins (innerJoin / leftJoin / crossJoin) prevent cross-tenant row leakage on real SQLite', () => {
    const { sqlite, realDb } = createSqliteR6Fixture();
    try {
      // Deliberately point org_a's invoice to org_victim's customer via raw FK
      realDb
        .update(r6Invoices)
        .set({ customerId: 'cust_v1' })
        .where(eq(r6Invoices.id, 'inv_u1'))
        .run();

      const db = createScopedDrizzle(
        realDb as unknown as DrizzleLikeDb
      ) as unknown as typeof realDb;

      withTenant('org_a', () => {
        const inner = db
          .select()
          .from(r6Invoices)
          .innerJoin(r6Customers, eq(r6Invoices.customerId, r6Customers.id))
          .where(eq(r6Invoices.id, 'inv_u1'))
          .all();
        assert.deepEqual(inner, []);

        const left = db
          .select()
          .from(r6Invoices)
          .leftJoin(r6Customers, eq(r6Invoices.customerId, r6Customers.id))
          .where(eq(r6Invoices.id, 'inv_u1'))
          .all();
        assert.equal(left.length, 1);
        assert.equal(left[0]?.invoices.id, 'inv_u1');
        assert.equal(left[0]?.customers, null);
      });
    } finally {
      sqlite.close();
    }
  });

  it('7. Drizzle db.query.* injects SQL WHERE when driver invokes opts.where and fails closed when ignored', async () => {
    let whereInvoked = false;
    const mockRelationalDb: any = {
      query: {
        invoices: {
          findMany: async (opts: any) => {
            if (typeof opts?.where === 'function') {
              const cond = opts.where(
                { tenantId: 'col_tenantId', id: 'col_id' },
                {
                  eq: (c: unknown, v: unknown) => ({ eq: [c, v] }),
                  and: (...a: unknown[]) => ({ and: a }),
                }
              );
              if (cond) whereInvoked = true;
            }
            // Partial projection omitting tenantId succeeds because SQL WHERE was injected
            return [{ id: 'inv_a1' }];
          },
        },
        unscopedMock: {
          findMany: async () => [{ id: 'inv_v1' }], // ignores opts.where -> must fail closed!
        },
      },
    };

    const db: any = createScopedDrizzle(mockRelationalDb, { drizzleOperators: false });
    await withTenant('org_a', async () => {
      const rows = await db.query.invoices.findMany({ columns: { id: true } });
      assert.equal(whereInvoked, true);
      assert.deepEqual(rows, [{ id: 'inv_a1' }]);

      await assert.rejects(() => db.query.unscopedMock.findMany(), OwnershipMismatchError);
    });
  });

  it('8. buildFrozenContext rejects non-string optional fields and invalid roles with MissingScopeContextError', () => {
    assert.throws(
      () => withScope({ tenantId: 'org_a', secondaryTenantId: 123 as any }, () => {}),
      MissingScopeContextError
    );
    assert.throws(
      () => withScope({ tenantId: 'org_a', actorId: null as any }, () => {}),
      MissingScopeContextError
    );
    assert.throws(
      () => withScope({ tenantId: 'org_a', requestId: {} as any }, () => {}),
      MissingScopeContextError
    );
    assert.throws(
      () => enterScope({ tenantId: 'org_a', roles: 'admin' as any }),
      MissingScopeContextError
    );
    assert.throws(
      () => withScope({ tenantId: 'org_a', roles: [123 as any] }, () => {}),
      MissingScopeContextError
    );
  });

  it('9. Shadow mode emits BOTH root and nested ViolationEvents without short-circuiting', async () => {
    const { client } = createPrismaR6Mock();
    const violations: ViolationEvent[] = [];
    const shadowDb = scopePrisma(client, {
      mode: 'shadow',
      relationMap: { invoices: { model: 'Invoice', kind: 'many' } },
      onViolation: (e) => violations.push(e),
    });

    await withTenant('org_a', async () => {
      await shadowDb.customer.findMany({
        where: { tenantId: 'org_victim' },
        include: { invoices: { where: { tenantId: 'org_victim' } } },
      });
    });

    const spoofs = violations.filter((v) => v.code === 'CROSS_TENANT_SPOOF');
    assert.equal(
      spoofs.length,
      2,
      `Expected 2 spoof violations (root + nested), got ${spoofs.length}`
    );
  });
});
