import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  BypassAuditError,
  CrossTenantSpoofError,
  MissingScopeContextError,
  PolicyDeniedError,
  createPolicyEvaluator,
  createScopedDrizzle,
  createScopedDrizzleAsync,
  scopePrisma,
  unsafeBypass,
  withDrizzleRls,
  withPrismaRls,
  withScope,
  withTenant,
  type DrizzleLikeDb,
  type PrismaLikeClient,
  type PrismaQueryHookParams,
} from '../src/index.js';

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
});

function setupSqlite() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE customers (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE invoices (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id TEXT NOT NULL, amount INTEGER NOT NULL);
    INSERT INTO customers VALUES ('cust_a', 'org_a', 'Alice Corp');
    INSERT INTO customers VALUES ('cust_b', 'org_b', 'Bob Corp');
    INSERT INTO invoices VALUES ('inv_a', 'org_a', 'cust_a', 100);
    INSERT INTO invoices VALUES ('inv_b', 'org_b', 'cust_b', 250);
    INSERT INTO invoices VALUES ('inv_cross', 'org_a', 'cust_b', 500);
  `);
  const db = drizzle(sqlite, { schema: { customers, invoices } });
  return { sqlite, db };
}

function createMockPrisma(
  overrides: {
    onQuery?: (model: string, op: string, args: Record<string, unknown>) => unknown;
    privateNotes?: Array<{ id: string; tenantId: string; userId: string }>;
    creditNotes?: Array<{ id: string; tenantId: string }>;
    codeRows?: Array<{ code: string; tenantId: string }>;
  } = {}
) {
  let dbCalls = 0;
  const rlsExecs: unknown[] = [];

  const baseClient: PrismaLikeClient = {
    $executeRaw: async (...args: unknown[]) => {
      rlsExecs.push(args);
      return 1;
    },
    $transaction: (async (fn: (tx: PrismaLikeClient) => Promise<unknown>) =>
      fn(baseClient)) as PrismaLikeClient['$transaction'],
    privateNote: {
      count: async ({ where }: { where: Record<string, unknown> }) => {
        dbCalls++;
        const notes = overrides.privateNotes ?? [];
        const ids = ((where.id as { in?: string[] })?.in ?? []) as string[];
        return notes.filter(
          (n) =>
            ids.includes(n.id) &&
            n.tenantId === where.tenantId &&
            (where.userId === undefined || n.userId === where.userId)
        ).length;
      },
    },
    creditNote: {
      count: async ({ where }: { where: Record<string, unknown> }) => {
        dbCalls++;
        const notes = overrides.creditNotes ?? [];
        const ids = ((where.id as { in?: string[] })?.in ?? []) as string[];
        return notes.filter((n) => ids.includes(n.id) && n.tenantId === where.tenantId).length;
      },
    },
    codeLookup: {
      count: async ({ where }: { where: Record<string, unknown> }) => {
        dbCalls++;
        const rows = overrides.codeRows ?? [];
        const codes = ((where.code as { in?: string[] })?.in ?? []) as string[];
        return rows.filter((r) => codes.includes(r.code) && r.tenantId === where.tenantId).length;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        dbCalls++;
        const rows = overrides.codeRows ?? [];
        const codes = ((where.code as { in?: string[] })?.in ?? []) as string[];
        return rows.filter((r) => codes.includes(r.code) && r.tenantId === where.tenantId);
      },
    },
    $extends(ext: Record<string, unknown>) {
      const q = ext.query as {
        $allModels: { $allOperations: (p: PrismaQueryHookParams) => Promise<unknown> };
        $allOperations: (p: PrismaQueryHookParams) => Promise<unknown>;
      };
      const wrapModel = (model: string) =>
        new Proxy(
          {},
          {
            get(_t, op) {
              return (args: Record<string, unknown> = {}) =>
                q.$allModels.$allOperations({
                  model,
                  operation: String(op),
                  args,
                  query: async (finalArgs) => {
                    dbCalls++;
                    if (overrides.onQuery) return overrides.onQuery(model, String(op), finalArgs);
                    return { model, op: String(op), args: finalArgs };
                  },
                });
            },
          }
        );

      return new Proxy(baseClient, {
        get(target, prop) {
          if (prop === '$executeRaw' || prop === '$queryRaw' || prop === '$queryRawUnsafe') {
            return (...rawArgs: unknown[]) =>
              q.$allOperations({
                operation: String(prop),
                args: rawArgs as unknown as Record<string, unknown>,
                query: async () => {
                  rlsExecs.push(rawArgs);
                  return 1;
                },
              });
          }
          if (prop === '$transaction') {
            return async <T>(fn: (tx: PrismaLikeClient) => Promise<T>): Promise<T> => {
              return fn(proxy);
            };
          }
          if (prop in target) return target[prop as string];
          const modelName = String(prop).charAt(0).toUpperCase() + String(prop).slice(1);
          return wrapModel(modelName);
        },
      });
    },
  };

  let proxy: PrismaLikeClient;
  return {
    client: baseClient,
    setProxy: (p: PrismaLikeClient) => {
      proxy = p;
    },
    getDbCalls: () => dbCalls,
    resetDbCalls: () => {
      dbCalls = 0;
    },
    rlsExecs,
  };
}

describe('Security R7 Hardening', () => {
  it('1. Drizzle join enforces joined table modelModes and authorize policy', async () => {
    const { sqlite, db } = setupSqlite();
    try {
      const scoped = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        mode: 'shadow',
        modelModes: { customers: 'enforce' },
      });

      const innerRows = await withTenant('org_a', async () =>
        (scoped as unknown as typeof db)
          .select({ invId: invoices.id, custId: customers.id, custTenant: customers.tenantId })
          .from(invoices)
          .innerJoin(customers, eq(invoices.customerId, customers.id))
      );

      // inv_cross points to cust_b (org_b); innerJoin must exclude cust_b even though invoices is in shadow mode
      assert.equal(innerRows.length, 1);
      assert.equal(innerRows[0]?.invId, 'inv_a');
      assert.equal(innerRows[0]?.custTenant, 'org_a');

      const leftRows = await withTenant('org_a', async () =>
        (scoped as unknown as typeof db)
          .select({ invId: invoices.id, custTenant: customers.tenantId })
          .from(invoices)
          .leftJoin(customers, eq(invoices.customerId, customers.id))
      );
      const crossRow = leftRows.find((r) => r.invId === 'inv_cross');
      assert.ok(crossRow);
      assert.equal(crossRow.custTenant, null);

      const authDb = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        authorize: ({ model }) => model !== 'customers',
      });
      await assert.rejects(
        () =>
          withTenant('org_a', async () =>
            (authDb as unknown as typeof db)
              .select()
              .from(invoices)
              .innerJoin(customers, eq(invoices.customerId, customers.id))
          ),
        PolicyDeniedError
      );
    } finally {
      sqlite.close();
    }
  });

  it('2. Drizzle db.select().from(table) enforces missing-context under modelModes', async () => {
    const { sqlite, db } = setupSqlite();
    try {
      const scoped = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        mode: 'shadow',
        modelModes: { invoices: 'enforce' },
      });

      assert.throws(() => {
        (scoped as unknown as typeof db).select().from(invoices);
      }, MissingScopeContextError);

      const custRows = await (scoped as unknown as typeof db).select().from(customers);
      assert.equal(custRows.length, 2);
    } finally {
      sqlite.close();
    }
  });

  it('3. createPolicyEvaluator handles transitive inheritance, cycles, modelRoles, and fail-closed on missing roles', async () => {
    const evaluate = createPolicyEvaluator({
      rolePermissions: {
        viewer: ['findMany', 'select'],
        editor: ['update'],
        admin: ['*'],
      },
      roleInherits: {
        admin: ['editor'],
        editor: ['viewer'],
        cycleA: ['cycleB'],
        cycleB: ['cycleA'],
      },
      modelRoles: {
        Billing: ['admin', 'finance'],
      },
    });

    // Transitive inheritance: editor -> viewer -> findMany
    assert.equal(
      evaluate({
        ctx: { tenantId: 'org_a', roles: ['editor'] },
        model: 'Invoice',
        operation: 'findMany',
      }),
      true
    );
    // Cycle safety: cycleA -> cycleB -> cycleA terminates cleanly and denies ungranted op
    assert.equal(
      evaluate({
        ctx: { tenantId: 'org_a', roles: ['cycleA'] },
        model: 'Invoice',
        operation: 'delete',
      }),
      false
    );
    // modelRoles allowlist blocks editor on Billing
    assert.equal(
      evaluate({
        ctx: { tenantId: 'org_a', roles: ['editor'] },
        model: 'Billing',
        operation: 'findMany',
      }),
      false
    );
    assert.equal(
      evaluate({
        ctx: { tenantId: 'org_a', roles: ['admin'] },
        model: 'Billing',
        operation: 'delete',
      }),
      true
    );
    // Fail-closed when roles missing or empty
    assert.equal(
      evaluate({ ctx: { tenantId: 'org_a' }, model: 'Invoice', operation: 'findMany' }),
      false
    );

    // Sync integration on Prisma & Drizzle
    const mock = createMockPrisma();
    const scopedPrisma = scopePrisma(mock.client, { authorize: evaluate }) as Record<string, any>;
    mock.setProxy(scopedPrisma as unknown as PrismaLikeClient);

    await assert.rejects(
      () =>
        withScope({ tenantId: 'org_a', roles: ['viewer'] }, () =>
          scopedPrisma.invoice.update({ where: { id: '1' }, data: { amount: 5 } })
        ),
      PolicyDeniedError
    );
    await withScope({ tenantId: 'org_a', roles: ['editor'] }, () =>
      scopedPrisma.invoice.findMany({ where: {} })
    );

    const { sqlite, db } = setupSqlite();
    try {
      const scopedDrizzle = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        authorize: evaluate,
      });
      const rows = await withScope({ tenantId: 'org_a', roles: ['editor'] }, () =>
        (scopedDrizzle as unknown as typeof db).select().from(invoices)
      );
      assert.equal(rows.length, 2);

      await assert.rejects(
        () =>
          withScope({ tenantId: 'org_a', roles: ['viewer'] }, async () =>
            (scopedDrizzle as unknown as typeof db)
              .update(invoices)
              .set({ amount: 999 })
              .where(eq(invoices.id, 'inv_a'))
          ),
        PolicyDeniedError
      );
    } finally {
      sqlite.close();
    }
  });

  it('4. strictForeignKeys + allowedScalarIdFields + actor-scoped FK verification', async () => {
    const mock = createMockPrisma({
      privateNotes: [
        { id: 'note_userA', tenantId: 'org_a', userId: 'user_a' },
        { id: 'note_userB', tenantId: 'org_a', userId: 'user_b' },
      ],
    });
    const scopedPrisma = scopePrisma(mock.client, {
      strictForeignKeys: true,
      allowedScalarIdFields: ['stripePriceId'],
      actorField: 'userId',
      actorScopedModels: ['PrivateNote'],
      foreignKeyMap: {
        noteId: { model: 'PrivateNote', mode: 'verify' },
      },
    }) as Record<string, any>;
    mock.setProxy(scopedPrisma as unknown as PrismaLikeClient);

    await withScope({ tenantId: 'org_a', actorId: 'user_a' }, async () => {
      // Undeclared organizationOrderId, parent_id, and { set: 'ord_VICTIM' } fail with 0 DB calls
      mock.resetDbCalls();
      await assert.rejects(
        () =>
          scopedPrisma.comment.create({ data: { id: 'c1', organizationOrderId: 'ord_VICTIM' } }),
        CrossTenantSpoofError
      );
      await assert.rejects(
        () => scopedPrisma.comment.create({ data: { id: 'c2', parent_id: 'p_VICTIM' } }),
        CrossTenantSpoofError
      );
      await assert.rejects(
        () =>
          scopedPrisma.comment.update({
            where: { id: 'c1' },
            data: { organizationOrderId: { set: 'ord_VICTIM' } },
          }),
        CrossTenantSpoofError
      );
      assert.equal(mock.getDbCalls(), 0);

      // Allowed: id, tenantId, userId, null, allowedScalarIdFields
      await scopedPrisma.comment.create({
        data: {
          id: 'c_ok',
          tenantId: 'org_a',
          userId: 'user_a',
          stripePriceId: 'price_123',
          organizationOrderId: null,
        },
      });
      assert.equal(mock.getDbCalls(), 1);

      // Actor-scoped FK verification: user_a cannot attach to user_b's PrivateNote in same tenant
      await assert.rejects(
        () => scopedPrisma.comment.create({ data: { id: 'c3', noteId: 'note_userB' } }),
        CrossTenantSpoofError
      );

      // user_a CAN attach to own PrivateNote
      await scopedPrisma.comment.create({ data: { id: 'c4', noteId: 'note_userA' } });
    });

    // Drizzle strictForeignKeys
    const { sqlite, db } = setupSqlite();
    try {
      const scopedDrizzle = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        strictForeignKeys: true,
        allowedScalarIdFields: ['customerId'],
      });
      await withTenant('org_a', async () => {
        assert.throws(() => {
          (scopedDrizzle as unknown as typeof db).insert(invoices).values({
            id: 'inv_x',
            tenantId: 'org_a',
            customerId: 'cust_a',
            amount: 10,
            secretParentId: 'p_victim',
          } as any);
        }, CrossTenantSpoofError);
      });
    } finally {
      sqlite.close();
    }
  });

  it('5. enforceOperations enforces destructive writes while keeping reads in shadow mode', async () => {
    const mock = createMockPrisma();
    const scopedPrisma = scopePrisma(mock.client, {
      mode: 'shadow',
      enforceOperations: ['delete', 'deleteMany', 'updateMany'],
    }) as Record<string, any>;
    mock.setProxy(scopedPrisma as unknown as PrismaLikeClient);

    // Reads stay in shadow mode (pass even without context)
    const readRes = await scopedPrisma.invoice.findMany({ where: {} });
    assert.ok(readRes);

    // Destructive writes enforce context + spoof checks
    await assert.rejects(
      () => scopedPrisma.invoice.delete({ where: { id: 'inv_b' } }),
      MissingScopeContextError
    );
    await withTenant('org_a', async () => {
      await assert.rejects(
        () => scopedPrisma.invoice.deleteMany({ where: { tenantId: 'org_b' } }),
        CrossTenantSpoofError
      );
      await assert.rejects(
        () =>
          scopedPrisma.invoice.updateMany({ where: { tenantId: 'org_b' }, data: { amount: 0 } }),
        CrossTenantSpoofError
      );
    });

    // Drizzle: select in shadow, delete in enforce
    const { sqlite, db } = setupSqlite();
    try {
      const scopedDrizzle = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        mode: 'shadow',
        enforceOperations: ['delete'],
      });

      const allShadow = await (scopedDrizzle as unknown as typeof db).select().from(invoices);
      assert.equal(allShadow.length, 3);

      await withTenant('org_a', async () => {
        await (scopedDrizzle as unknown as typeof db)
          .delete(invoices)
          .where(eq(invoices.id, 'inv_b'));
      });
      // inv_b belongs to org_b so enforced delete must leave it untouched
      const remaining = sqlite.prepare('SELECT id FROM invoices WHERE id = ?').all('inv_b');
      assert.equal(remaining.length, 1);
    } finally {
      sqlite.close();
    }
  });

  it('6. createScopedDrizzleAsync resolves operators asynchronously and isolates SQLite ops', async () => {
    const { sqlite, db } = setupSqlite();
    try {
      const scoped = await createScopedDrizzleAsync(db as unknown as DrizzleLikeDb);

      const rows = await withTenant('org_a', () =>
        (scoped as unknown as typeof db).select().from(invoices)
      );
      assert.equal(rows.length, 2);
      assert.ok(rows.every((r) => r.tenantId === 'org_a'));

      // Update cannot touch org_b
      await withTenant('org_a', () =>
        (scoped as unknown as typeof db)
          .update(invoices)
          .set({ amount: 999 })
          .where(eq(invoices.id, 'inv_b'))
      );
      const invB = sqlite.prepare('SELECT amount FROM invoices WHERE id = ?').get('inv_b') as {
        amount: number;
      };
      assert.equal(invB.amount, 250);

      // onConflictDoUpdate cannot overwrite org_b
      await withTenant('org_a', () =>
        (scoped as unknown as typeof db)
          .insert(invoices)
          .values({ id: 'inv_b', tenantId: 'org_a', customerId: 'cust_a', amount: 777 })
          .onConflictDoUpdate({ target: invoices.id, set: { amount: 777 } })
      );
      const invBAfter = sqlite.prepare('SELECT amount FROM invoices WHERE id = ?').get('inv_b') as {
        amount: number;
      };
      assert.equal(invBAfter.amount, 250);

      // Delete cannot remove org_b
      await withTenant('org_a', () =>
        (scoped as unknown as typeof db).delete(invoices).where(eq(invoices.id, 'inv_b'))
      );
      const stillThere = sqlite.prepare('SELECT id FROM invoices WHERE id = ?').get('inv_b');
      assert.ok(stillThere);
    } finally {
      sqlite.close();
    }
  });

  it('7. allowBypass: false and allowedBypassActors govern unsafeBypass while preserving RLS helpers', async () => {
    const mock = createMockPrisma();
    const lockedPrisma = scopePrisma(mock.client, { allowBypass: false }) as Record<string, any>;
    mock.setProxy(lockedPrisma as unknown as PrismaLikeClient);

    await assert.rejects(
      () =>
        unsafeBypass({ reason: 'maintenance job', actor: 'cron:billing' }, () =>
          lockedPrisma.invoice.findMany({ where: {} })
        ),
      BypassAuditError
    );

    // withPrismaRls still works when allowBypass: false
    await withTenant('org_a', () =>
      withPrismaRls(lockedPrisma as unknown as PrismaLikeClient, async (tx) => {
        return (tx as Record<string, any>).invoice.findMany({ where: {} });
      })
    );
    assert.ok(mock.rlsExecs.length >= 1);

    // allowedBypassActors permits listed actor and rejects others
    const allowlistPrisma = scopePrisma(mock.client, {
      allowedBypassActors: ['cron:billing'],
    }) as Record<string, any>;
    mock.setProxy(allowlistPrisma as unknown as PrismaLikeClient);

    await unsafeBypass({ reason: 'nightly reconciliation', actor: 'CRON:BILLING' }, () =>
      allowlistPrisma.invoice.findMany({ where: {} })
    );
    await assert.rejects(
      () =>
        unsafeBypass({ reason: 'ad-hoc export', actor: 'user:rogue' }, () =>
          allowlistPrisma.invoice.findMany({ where: {} })
        ),
      BypassAuditError
    );

    // Drizzle allowBypass: false + allowedBypassActors + withDrizzleRls
    const { sqlite, db } = setupSqlite();
    try {
      const lockedDrizzle = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        allowBypass: false,
      });
      await assert.rejects(
        () =>
          unsafeBypass({ reason: 'maintenance job', actor: 'cron:billing' }, async () =>
            (lockedDrizzle as unknown as typeof db).select().from(invoices)
          ),
        BypassAuditError
      );

      const allowlistDrizzle = createScopedDrizzle(db as unknown as DrizzleLikeDb, {
        allowedBypassActors: ['cron:billing'],
      });
      const okRows = await unsafeBypass(
        { reason: 'nightly reconciliation', actor: 'cron:billing' },
        () => (allowlistDrizzle as unknown as typeof db).select().from(invoices)
      );
      assert.equal(okRows.length, 3);

      await assert.rejects(
        () =>
          unsafeBypass({ reason: 'ad-hoc export', actor: 'user:rogue' }, async () =>
            (allowlistDrizzle as unknown as typeof db).select().from(invoices)
          ),
        BypassAuditError
      );

      // withDrizzleRls still succeeds when allowBypass: false
      const rlsQueries: unknown[] = [];
      const mockPgDrizzle: DrizzleLikeDb = {
        execute: async (q: unknown) => {
          rlsQueries.push(q);
          return [];
        },
        transaction: async <T>(fn: (tx: DrizzleLikeDb) => Promise<T>): Promise<T> => {
          return fn(mockPgDrizzle);
        },
      };
      const scopedPg = createScopedDrizzle(mockPgDrizzle, { allowBypass: false });
      await withTenant('org_a', () => withDrizzleRls(scopedPg, async () => 'ok', { driver: 'pg' }));
      assert.equal(rlsQueries.length, 1);
    } finally {
      sqlite.close();
    }
  });

  it('8. Nested connectOrCreate.create and updateMany.data are checked by foreignKeyMap and strictForeignKeys', async () => {
    const mock = createMockPrisma({
      privateNotes: [
        { id: 'note_userA', tenantId: 'org_a', userId: 'user_a' },
        { id: 'note_userB', tenantId: 'org_a', userId: 'user_b' },
      ],
    });
    const scopedVerify = scopePrisma(mock.client, {
      strictForeignKeys: true,
      actorField: 'userId',
      actorScopedModels: ['PrivateNote'],
      foreignKeyMap: {
        noteId: { model: 'PrivateNote', mode: 'verify' },
      },
    }) as Record<string, any>;
    mock.setProxy(scopedVerify as unknown as PrismaLikeClient);

    await withScope({ tenantId: 'org_a', actorId: 'user_a' }, async () => {
      // Single-object connectOrCreate.create caught by foreignKeyMap verify
      await assert.rejects(
        () =>
          scopedVerify.invoice.update({
            where: { id: 'inv_1' },
            data: {
              comments: {
                connectOrCreate: {
                  where: { id: 'c1' },
                  create: { noteId: 'note_userB' },
                },
              },
            },
          }),
        CrossTenantSpoofError
      );

      // Array-form connectOrCreate.create caught by foreignKeyMap verify
      await assert.rejects(
        () =>
          scopedVerify.invoice.update({
            where: { id: 'inv_1' },
            data: {
              comments: {
                connectOrCreate: [
                  { where: { id: 'c1' }, create: { noteId: 'note_userA' } },
                  { where: { id: 'c2' }, create: { noteId: 'note_userB' } },
                ],
              },
            },
          }),
        CrossTenantSpoofError
      );

      // Undeclared scalar FK inside connectOrCreate.create and updateMany.data caught with 0 DB calls
      mock.resetDbCalls();
      await assert.rejects(
        () =>
          scopedVerify.invoice.update({
            where: { id: 'inv_1' },
            data: {
              comments: {
                connectOrCreate: {
                  where: { id: 'c1' },
                  create: { secretParentId: 'p_VICTIM' },
                },
              },
            },
          }),
        CrossTenantSpoofError
      );
      await assert.rejects(
        () =>
          scopedVerify.invoice.update({
            where: { id: 'inv_1' },
            data: {
              comments: {
                updateMany: {
                  where: {},
                  data: { secretParentId: 'p_VICTIM' },
                },
              },
            },
          }),
        CrossTenantSpoofError
      );
      assert.equal(mock.getDbCalls(), 0);
    });

    // foreignKeyMap mode: 'reject' catches connectOrCreate.create with 0 DB calls
    const scopedReject = scopePrisma(mock.client, {
      foreignKeyMap: { noteId: { model: 'PrivateNote', mode: 'reject' } },
    }) as Record<string, any>;
    mock.setProxy(scopedReject as unknown as PrismaLikeClient);
    mock.resetDbCalls();
    await withTenant('org_a', async () => {
      await assert.rejects(
        () =>
          scopedReject.invoice.update({
            where: { id: 'inv_1' },
            data: {
              comments: {
                connectOrCreate: { where: { id: 'c1' }, create: { noteId: 'note_userB' } },
              },
            },
          }),
        CrossTenantSpoofError
      );
    });
    assert.equal(mock.getDbCalls(), 0);
  });

  it('9. Non-unique targetField uses distinct matched values so duplicate rows cannot mask a cross-tenant ID', async () => {
    const mock = createMockPrisma({
      codeRows: [
        { code: 'code_own', tenantId: 'org_a' },
        { code: 'code_own', tenantId: 'org_a' },
        { code: 'code_victim', tenantId: 'org_b' },
      ],
    });
    const scoped = scopePrisma(mock.client, {
      foreignKeyMap: {
        refCode: { model: 'CodeLookup', targetField: 'code', mode: 'verify' },
      },
    }) as Record<string, any>;
    mock.setProxy(scoped as unknown as PrismaLikeClient);

    await withTenant('org_a', async () => {
      await assert.rejects(
        () =>
          scoped.invoice.createMany({
            data: [
              { id: 'i1', refCode: 'code_own' },
              { id: 'i2', refCode: 'code_victim' },
            ],
          }),
        CrossTenantSpoofError
      );
    });
  });

  it('10. Lowercase foreignKeyMap model name resolves camelCase Prisma delegate via case-insensitive fallback', async () => {
    const mock = createMockPrisma({
      creditNotes: [
        { id: 'cn_own', tenantId: 'org_a' },
        { id: 'cn_victim', tenantId: 'org_b' },
      ],
    });
    const scoped = scopePrisma(mock.client, {
      foreignKeyMap: {
        creditNoteId: { model: 'creditnote', mode: 'verify' },
      },
    }) as Record<string, any>;
    mock.setProxy(scoped as unknown as PrismaLikeClient);

    await withTenant('org_a', async () => {
      await scoped.invoice.create({ data: { id: 'i1', creditNoteId: 'cn_own' } });
      await assert.rejects(
        () => scoped.invoice.create({ data: { id: 'i2', creditNoteId: 'cn_victim' } }),
        CrossTenantSpoofError
      );
    });
  });
});
