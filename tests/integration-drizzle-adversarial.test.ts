/* Real drizzle-orm against a real SQLite database: query shapes that used to escape the guard. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { and, desc, eq, exists, inArray, relations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  alias,
  type AnySQLiteColumn,
  QueryBuilder,
  sqliteTable,
  text,
  unionAll,
} from 'drizzle-orm/sqlite-core';
import {
  createScopedDrizzle,
  CrossTenantSpoofError,
  MissingScopeContextError,
  RawQueryBlockedError,
  unsafeSwitchTenant,
  withTenant,
} from '../src/index.js';
import type { DrizzleScopeConfig } from '../src/types.js';

type Any = any;

const plans = sqliteTable('plans', { id: text('id').primaryKey(), label: text('label').notNull() });
const customers = sqliteTable('customers', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  name: text('name').notNull(),
  planId: text('plan_id'),
});
const invoices = sqliteTable('invoices', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  customerId: text('customer_id').notNull(),
  pii: text('pii').notNull(),
});
const nodes = sqliteTable('nodes', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  parentId: text('parent_id').references((): AnySQLiteColumn => nodes.id),
});
const customerRelations = relations(customers, ({ many }) => ({ invoices: many(invoices) }));
const invoiceRelations = relations(invoices, ({ one }) => ({
  customer: one(customers, { fields: [invoices.customerId], references: [customers.id] }),
}));

const sqlite = new Database(':memory:');
sqlite.exec(`
  create table plans(id text primary key, label text not null);
  create table customers(id text primary key, tenant_id text not null, name text not null, plan_id text);
  create table invoices(id text primary key, tenant_id text not null, customer_id text not null, pii text not null);
  create table nodes(id text primary key, tenant_id text not null, parent_id text references nodes(id));
`);
const raw = drizzle(sqlite, {
  schema: { plans, customers, invoices, nodes, customerRelations, invoiceRelations },
});
const scope = (config: DrizzleScopeConfig = {}): Any =>
  createScopedDrizzle(raw as Any, { excludeModels: ['plans'], ...config });
const db = scope();
const asA = <T>(fn: () => T): T => withTenant('A', fn);
const pii = { pii: invoices.pii };
const victims = (): string =>
  JSON.stringify([
    sqlite.prepare("select * from customers where tenant_id = 'V' order by id").all(),
    sqlite.prepare("select * from invoices where tenant_id = 'V' order by id").all(),
  ]);

describe('Real Drizzle + SQLite: adversarial query shapes', () => {
  beforeEach(() => {
    sqlite.exec(`
      delete from plans; delete from customers; delete from invoices; delete from nodes;
      insert into nodes values ('nv','V',null);
      insert into plans values ('pro', 'Pro');
      insert into customers values ('ca','A','own','pro'), ('cv','V','VICTIM','pro');
      insert into invoices values
        ('ia','A','ca','OWN'), ('ib','A','cv','OWN'), ('iv','V','cv','VICTIM'), ('ix','V','ca','VICTIM');
    `);
  });

  // Each query must return only the attacker's own data.
  const contained: Array<[string, () => unknown, number]> = [
    [
      'raw OR in where',
      () =>
        db
          .select(pii)
          .from(invoices)
          .where(sql`1=1 or ${invoices.id} = 'zz'`),
      2,
    ],
    [
      'raw OR in a join condition',
      () =>
        db
          .select({ n: customers.name })
          .from(invoices)
          .innerJoin(customers, sql`1=1 or 1=0`),
      2,
    ],
    [
      'select().catch()',
      () =>
        db
          .select(pii)
          .from(invoices)
          .catch(() => 'swallowed'),
      2,
    ],
    [
      'where() replaced by a later where()',
      () =>
        db
          .select(pii)
          .from(invoices)
          .$dynamic()
          .where(eq(invoices.id, 'ia'))
          .where(sql`1=1`),
      2,
    ],
    [
      'where() before crossJoin',
      () =>
        db
          .select({ n: customers.name })
          .from(invoices)
          .where(eq(invoices.id, 'ia'))
          .crossJoin(customers),
      1,
    ],
    [
      'rightJoin',
      () =>
        db
          .select({ n: customers.name })
          .from(invoices)
          .rightJoin(customers, eq(invoices.customerId, customers.id)),
      1,
    ],
    [
      'fullJoin',
      () =>
        db
          .select({ n: customers.name })
          .from(invoices)
          .fullJoin(customers, eq(invoices.customerId, customers.id)),
      1,
    ],
    [
      'aliased table',
      () => {
        const c = alias(customers, 'c2');
        return db.select({ n: c.name }).from(c);
      },
      1,
    ],
    [
      'subquery join',
      () => {
        const sq = db.select({ id: customers.id, n: customers.name }).from(customers).as('sq');
        return db.select({ n: sq.n }).from(invoices).innerJoin(sq, eq(sq.id, invoices.customerId));
      },
      1,
    ],
    [
      'inArray subquery',
      () =>
        db
          .select(pii)
          .from(invoices)
          .where(inArray(invoices.customerId, db.select({ id: customers.id }).from(customers))),
      1,
    ],
    [
      'exists subquery',
      () =>
        db
          .select(pii)
          .from(invoices)
          .where(exists(db.select().from(customers).where(eq(customers.name, 'VICTIM')))),
      0,
    ],
    [
      'CTE',
      () => {
        const q = db.$with('q').as(db.select({ n: customers.name }).from(customers));
        return db.with(q).select({ n: q.n }).from(q);
      },
      1,
    ],
    [
      'CTE callback',
      () => {
        const q = db.$with('q').as((qb: Any) => qb.select({ n: customers.name }).from(customers));
        return db.with(q).select({ n: q.n }).from(q);
      },
      1,
    ],
    [
      'select after with()',
      () => {
        const q = db.$with('q').as(db.select({ n: customers.name }).from(customers));
        return db.with(q).select(pii).from(invoices);
      },
      2,
    ],
    [
      'union',
      () =>
        db
          .select(pii)
          .from(invoices)
          .union(db.select({ pii: customers.name }).from(customers)),
      2,
    ],
    ['unionAll()', () => unionAll(db.select(pii).from(invoices), db.select(pii).from(invoices)), 4],
    ['db.query', () => db.query.invoices.findMany({ where: () => sql`1=1 or 1=1` }), 2],
    [
      'db.query nested many without tenant column',
      () =>
        db.query.customers.findMany({
          columns: { id: true },
          with: { invoices: { columns: { pii: true } } },
        }),
      1,
    ],
    [
      'db.query nested one',
      () =>
        db.query.invoices.findMany({
          columns: { id: true },
          with: { customer: { columns: { name: true } } },
        }),
      2,
    ],
    ['db.query sync()', () => db.query.invoices.findMany().sync(), 2],
    ['transaction', () => db.transaction((tx: Any) => tx.select(pii).from(invoices).all()), 2],
    [
      'groupBy, orderBy callback, limit',
      () =>
        db
          .select({ c: invoices.customerId, n: sql`count(*)`.as('n') })
          .from(invoices)
          .groupBy(invoices.customerId)
          .orderBy((f: Any) => desc(f.n))
          .limit(5),
      2,
    ],
    [
      'shared table join',
      () =>
        db
          .select({ n: customers.name, l: plans.label })
          .from(plans)
          .innerJoin(customers, eq(customers.planId, plans.id)),
      1,
    ],
  ];
  for (const [name, run, count] of contained) {
    it(name, async () => {
      const rows = (await asA(async () => run())) as unknown[];
      assert.equal(rows.length, count);
      assert.doesNotMatch(JSON.stringify(rows), /VICTIM/);
    });
  }

  const blocked: Array<[string, () => unknown, new (...args: never[]) => Error]> = [
    [
      'raw scalar subquery in fields',
      () => db.select({ x: sql`(select group_concat(pii) from invoices)` }).from(invoices),
      RawQueryBlockedError,
    ],
    [
      'raw subquery in where',
      () =>
        db
          .select(pii)
          .from(invoices)
          .where(sql`exists (select 1 from customers)`),
      RawQueryBlockedError,
    ],
    [
      'raw subquery in orderBy',
      () =>
        db
          .select(pii)
          .from(invoices)
          .orderBy(sql`(select count(*) from customers)`),
      RawQueryBlockedError,
    ],
    [
      'raw subquery in set',
      () => db.update(invoices).set({ pii: sql`(select pii from invoices where id = 'iv')` }),
      RawQueryBlockedError,
    ],
    [
      'sql.raw that closes the parenthesis',
      () => db.select(pii).from(invoices).where(sql.raw('1=1) or (1=1')),
      RawQueryBlockedError,
    ],
    [
      'sql.raw with a comment',
      () => db.select(pii).from(invoices).where(sql.raw('1=1 --')),
      RawQueryBlockedError,
    ],
    ['raw from()', () => db.select({ x: sql`1` }).from(sql`invoices`), RawQueryBlockedError],
    [
      'unscoped CTE',
      () => db.$with('q').as(new QueryBuilder().select().from(customers)),
      RawQueryBlockedError,
    ],
    [
      'unscoped union side',
      () => db.select(pii).from(invoices).union(raw.select(pii).from(invoices)),
      RawQueryBlockedError,
    ],
    [
      'unscoped exists',
      () =>
        db
          .select(pii)
          .from(invoices)
          .where(exists(raw.select().from(customers))),
      RawQueryBlockedError,
    ],
    [
      'insert().select()',
      () => db.insert(invoices).select(db.select().from(invoices)),
      RawQueryBlockedError,
    ],
    ['db.all()', () => db.all(sql`select * from invoices`), RawQueryBlockedError],
    ['db.get()', () => db.get(sql`select * from invoices`), RawQueryBlockedError],
    ['db.values()', () => db.values(sql`select * from invoices`), RawQueryBlockedError],
    ['db.run()', () => db.run(sql`delete from invoices`), RawQueryBlockedError],
    ['db.$client', () => db.$client.prepare('select * from invoices').all(), RawQueryBlockedError],
    ['db.session', () => db.session, RawQueryBlockedError],
    [
      'class instance row',
      () => {
        class Row {
          id = 'n';
          tenantId = 'V';
          customerId = 'ca';
          pii = 'x';
        }
        return db.insert(invoices).values(new Row());
      },
      CrossTenantSpoofError,
    ],
    [
      'second row spoofed',
      () =>
        db.insert(invoices).values([
          { id: '1', customerId: 'ca', pii: 'x' },
          { id: '2', tenantId: 'V', customerId: 'ca', pii: 'x' },
        ]),
      CrossTenantSpoofError,
    ],
    [
      'tenant set to SQL',
      () => db.update(invoices).set({ tenantId: sql`'V'` }),
      CrossTenantSpoofError,
    ],
    ['tenant set', () => db.update(invoices).set({ tenantId: 'V' }), CrossTenantSpoofError],
    [
      'tenant set on conflict',
      () =>
        db
          .insert(invoices)
          .values({ id: 'ia', customerId: 'ca', pii: 'x' })
          .onConflictDoUpdate({ target: invoices.id, set: { tenantId: 'V' } }),
      CrossTenantSpoofError,
    ],
  ];
  for (const [name, run, ErrorClass] of blocked) {
    it(`blocks ${name}`, async () => {
      const before = victims();
      await assert.rejects(async () => asA(async () => run()), ErrorClass);
      assert.equal(victims(), before);
    });
  }

  it('writes never touch victim rows', async () => {
    const before = victims();
    await asA(async () => {
      await db.delete(invoices).where(sql`${invoices.pii} = 'VICTIM' or 1=0`);
      await db
        .update(invoices)
        .set({ pii: 'x' })
        .where(sql`1=1 or 1=1`);
      await db
        .update(invoices)
        .set({ pii: customers.name })
        .from(customers)
        .where(eq(invoices.customerId, customers.id));
      await db
        .insert(invoices)
        .values({ id: 'iv', customerId: 'ca', pii: 'PWNED' })
        .onConflictDoUpdate({ target: invoices.id, set: { pii: 'PWNED' }, where: sql`1=1 or 1=1` });
      await db.delete(invoices).catch(() => undefined);
    });
    assert.equal(victims(), before);
    assert.equal(
      sqlite.prepare("select count(*) n from invoices where tenant_id = 'A'").pluck().get(),
      0
    );
  });

  it('foreign keys never store a reference to a victim row', async () => {
    const stored = () =>
      sqlite
        .prepare(
          "select count(*) n from invoices where tenant_id = 'A' and customer_id = 'cv' and id <> 'ib'"
        )
        .pluck()
        .get();
    const attacks: Array<() => unknown> = [
      () => db.insert(invoices).values({ id: 'n', customerId: 'cv', pii: 'x' }),
      () =>
        db.insert(invoices).values([
          { id: 'n', customerId: 'ca', pii: 'x' },
          { id: 'm', customerId: 'cv', pii: 'x' },
        ]),
      () =>
        db
          .insert(invoices)
          .values({ id: 'ia', customerId: 'ca', pii: 'x' })
          .onConflictDoUpdate({ target: invoices.id, set: { customerId: 'cv' } }),
      () => db.update(invoices).set({ customerId: 'cv' }).where(eq(invoices.id, 'ia')),
      () =>
        db
          .update(invoices)
          .set({ customerId: sql`'cv'` })
          .where(eq(invoices.id, 'ia')),
      () =>
        db
          .insert(invoices)
          .values({ id: 'n', customerId: sql.placeholder('c'), pii: 'x' })
          .prepare()
          .run({ c: 'cv' }),
    ];
    for (const attack of attacks) {
      await assert.rejects(async () => asA(async () => attack()), /NOT NULL/);
      assert.equal(stored(), 0);
    }
    await asA(async () => {
      const [row] = await db
        .insert(invoices)
        .values({ id: 'n', customerId: 'ca', pii: 'x' })
        .returning();
      assert.equal(row.customerId, 'ca');
      // Parent and child in one statement, and a nullable key
      await db.insert(nodes).values([{ id: 'p' }, { id: 'c', parentId: 'p' }]);
      await db.insert(nodes).values({ id: 'x', parentId: 'nv' });
      assert.deepEqual(
        await db.select({ id: nodes.id, parentId: nodes.parentId }).from(nodes).orderBy(nodes.id),
        [
          { id: 'c', parentId: 'p' },
          { id: 'p', parentId: null },
          { id: 'x', parentId: null },
        ]
      );
    });
    assert.throws(
      () =>
        asA(() =>
          scope({ foreignKeyMap: { customerId: { model: 'customers', mode: 'reject' } } })
            .insert(invoices)
            .values({ id: 'z', customerId: 'ca', pii: 'x' })
        ),
      CrossTenantSpoofError
    );
    assert.ok(
      asA(() =>
        scope({ strictForeignKeys: true })
          .insert(invoices)
          .values({ id: 'z', customerId: 'ca', pii: 'x' })
          .run()
      )
    );
  });

  it('a getter cannot change the tenant between check and write', async () => {
    let reads = 0;
    const set = {
      pii: 'x',
      get tenantId() {
        return reads++ === 0 ? 'A' : 'V';
      },
    };
    await asA(async () => db.update(invoices).set(set));
    assert.equal(
      sqlite.prepare("select count(*) n from invoices where tenant_id = 'A'").pluck().get(),
      2
    );
  });

  it('legitimate writes work and returning() passes rows through', async () => {
    await asA(async () => {
      assert.deepEqual(
        await db
          .insert(invoices)
          .values({ id: 'n', customerId: 'ca', pii: 'p' })
          .returning({ t: invoices.tenantId }),
        [{ t: 'A' }]
      );
      assert.deepEqual(
        await db
          .update(invoices)
          .set({ pii: 'q' })
          .where(and(eq(invoices.id, 'n')))
          .returning(pii),
        [{ pii: 'q' }]
      );
      await db
        .insert(invoices)
        .values({ id: 'n', customerId: 'ca', pii: 'r' })
        .onConflictDoUpdate({ target: invoices.id, set: { pii: 'r' } });
      assert.deepEqual(db.select(pii).from(invoices).where(eq(invoices.id, 'n')).get(), {
        pii: 'r',
      });
      assert.equal(await db.$count(invoices), 3);
      assert.equal(await db.$count(invoices, sql`1=1 or 1=1`), 3);
      assert.deepEqual(await db.select().from(plans), [{ id: 'pro', label: 'Pro' }]);
    });
  });

  it('prepared statements only run in the scope they were built for', () => {
    const build = () => db.select(pii).from(invoices).prepare();
    const byId = asA(() =>
      db
        .select(pii)
        .from(invoices)
        .where(eq(invoices.id, sql.placeholder('id')))
        .prepare()
    );
    assert.deepEqual(
      asA(() => [byId.all({ id: 'ia' }), byId.all({ id: 'iv' })]),
      [[{ pii: 'OWN' }], []]
    );
    const own = asA(build);
    assert.equal(asA(() => own.all()).length, 2);
    assert.throws(() => own.all(), CrossTenantSpoofError);
    asA(() => {
      const other = unsafeSwitchTenant({ reason: 'test setup', actor: 'test' }, 'V', build);
      assert.throws(() => other.all(), CrossTenantSpoofError);
    });
  });

  it('tables without the tenant column need to be declared as shared', () => {
    const strict = scope({ excludeModels: undefined });
    assert.throws(() => asA(() => strict.select().from(plans)), MissingScopeContextError);
    assert.throws(
      () => asA(() => strict.insert(plans).values({ id: 'x', label: 'x' })),
      MissingScopeContextError
    );
    // A table missing from scopedModels is still filtered when it carries the tenant column.
    const listed = scope({ excludeModels: undefined, scopedModels: ['customers'] });
    assert.equal(asA(() => listed.select().from(invoices).all()).length, 2);
    assert.equal(asA(() => listed.select().from(plans).all()).length, 1);
  });

  it('shadow mode without a tenant still enforces tables set to enforce inside transactions', () => {
    const shadow = scope({ mode: 'shadow', modelModes: { invoices: 'enforce' } });
    shadow.transaction((tx: Any) => {
      assert.equal(tx.select().from(customers).all().length, 2);
      assert.throws(() => tx.select().from(invoices).all(), MissingScopeContextError);
    });
  });
});
