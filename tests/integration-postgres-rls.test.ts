/* Real PostgreSQL row-level security. Needs DATABASE_URL pointing at a role that can create roles. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import pg from 'pg';
import {
  createScopedDrizzle,
  RawQueryBlockedError,
  scopePrisma,
  withDrizzleRls,
  withPrismaRls,
  withScope,
  withTenant,
} from '../src/index.js';

type Any = any;
const url = process.env.DATABASE_URL;
const notes = pgTable('rls_notes', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  body: text('body').notNull(),
});
const TENANTS = ['A', 'V'] as const;
const POOL = 2;
const setting = "current_setting('app.current_tenant_id', true)";

describe('Real PostgreSQL RLS', { skip: url ? false : 'DATABASE_URL is not set' }, () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let prisma: Any;
  let db: Any;

  before(async () => {
    admin = new pg.Pool({ connectionString: url, max: 1 });
    await admin.query(`
      drop table if exists rls_notes;
      create table rls_notes(id text primary key, tenant_id text not null, body text not null);
      do $$ begin
        if not exists (select from pg_roles where rolname = 'scopemw_app') then
          create role scopemw_app login password 'scopemw_app' nosuperuser nobypassrls;
        end if;
      end $$;
      grant select, insert, update, delete on rls_notes to scopemw_app;
      alter table rls_notes enable row level security;
      alter table rls_notes force row level security;
      create policy tenant_isolation on rls_notes
        using (tenant_id = ${setting}) with check (tenant_id = ${setting});
    `);
    const appUrl = new URL(url!);
    appUrl.username = 'scopemw_app';
    appUrl.password = 'scopemw_app';
    pool = new pg.Pool({ connectionString: appUrl.href, max: POOL });
    db = drizzle(pool);
    appUrl.searchParams.set('connection_limit', String(POOL));
    const { PrismaClient } = createRequire(import.meta.url)(
      path.resolve('node_modules/.scopemw/postgres')
    ) as Any;
    prisma = new PrismaClient({ datasources: { db: { url: appUrl.href } } });
  });
  after(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin?.end();
  });
  beforeEach(async () => {
    await admin.query(`
      truncate rls_notes;
      insert into rls_notes select t || i, t, t from unnest(array['A','V']) t, generate_series(1, 3) i;
    `);
  });

  const noBleed = async (): Promise<void> => {
    // Visit every pooled connection at once: none may keep a tenant or show a row.
    const clients = await Promise.all(Array.from({ length: POOL }, () => pool.connect()));
    for (const c of clients) {
      const { rows } = await c.query(
        `select ${setting} as tenant, (select count(*)::int from rls_notes) as n`
      );
      c.release();
      assert.ok(!rows[0].tenant, `setting leaked: ${rows[0].tenant}`);
      assert.equal(rows[0].n, 0);
    }
    await Promise.all(
      Array.from({ length: POOL * 2 }, async () => assert.equal(await prisma.rlsNote.count(), 0))
    );
  };

  it('the test role is really subject to RLS', async () => {
    const { rows } = await pool.query(
      'select rolsuper, rolbypassrls from pg_roles where rolname = current_user'
    );
    assert.deepEqual(rows[0], { rolsuper: false, rolbypassrls: false });
    await noBleed();
  });

  const engines: Array<[string, () => Any]> = [
    ['unscoped client', () => ({ prisma, db })],
    ['scoped client', () => ({ prisma: scopePrisma(prisma), db: createScopedDrizzle(db) })],
  ];
  for (const [label, clients] of engines) {
    it(`concurrent Prisma and Drizzle transactions never cross tenants (${label})`, async () => {
      const c = clients();
      await Promise.all(
        Array.from({ length: 60 }, (_, i) => {
          const tenant = TENANTS[i % 2]!;
          const rollback = i % 5 === 0;
          const victim = tenant === 'A' ? 'V1' : 'A1';
          const check = (rows: Array<{ tenantId: string }>): void => {
            assert.ok(rows.length >= 3);
            assert.ok(rows.every((r) => r.tenantId === tenant));
          };
          const run = withTenant(tenant, () =>
            i % 4 < 2
              ? withPrismaRls(
                  c.prisma as Any,
                  async (tx: Any) => {
                    check(await tx.rlsNote.findMany());
                    assert.equal(
                      (
                        await tx.rlsNote.updateMany({
                          where: { id: victim },
                          data: { body: 'PWNED' },
                        })
                      ).count,
                      0
                    );
                    await tx.rlsNote.create({ data: { id: `n${i}`, tenantId: tenant, body: 'x' } });
                    if (rollback) throw new Error('rollback');
                  },
                  { transactionOptions: { maxWait: 20_000, timeout: 20_000 } }
                )
              : withDrizzleRls(c.db, async (tx: Any) => {
                  check(await tx.select().from(notes));
                  assert.deepEqual(
                    await tx.delete(notes).where(eq(notes.id, victim)).returning(),
                    []
                  );
                  await tx.insert(notes).values({ id: `n${i}`, tenantId: tenant, body: 'x' });
                  if (rollback) throw new Error('rollback');
                })
          );
          return rollback ? assert.rejects(run, /rollback/) : run;
        })
      );
      const { rows } = await admin.query(
        "select tenant_id, count(*)::int n, count(*) filter (where body = 'PWNED')::int p from rls_notes group by 1 order by 1"
      );
      assert.deepEqual(rows, [
        { tenant_id: 'A', n: 27, p: 0 },
        { tenant_id: 'V', n: 27, p: 0 },
      ]);
      await noBleed();
    });
  }

  it('the database itself rejects writes for another tenant', async () => {
    const row = { id: 'evil', tenantId: 'V', body: 'x' };
    await assert.rejects(
      withTenant('A', () => withPrismaRls(prisma, (tx: Any) => tx.rlsNote.create({ data: row }))),
      /row-level security/
    );
    await assert.rejects(
      withTenant('A', () => withDrizzleRls(db, (tx: Any) => tx.insert(notes).values(row))),
      (err: Error) =>
        /row-level security/.test(`${err.message} ${(err.cause as Error | undefined)?.message}`)
    );
    await noBleed();
  });

  it('tenant ids are bound parameters, and secondary settings are applied', async () => {
    const hostile = "x', false); drop table rls_notes; --";
    const read = sql`select ${sql.raw(setting)} as t, current_setting('app.workspace', true) as w`;
    await withScope({ tenantId: hostile, secondaryTenantId: 'ws' }, async () => {
      const options = { secondarySettingName: 'app.workspace' };
      const viaDrizzle = await withDrizzleRls(
        db,
        async (tx: Any) => (await tx.execute(read)).rows,
        options
      );
      const viaPrisma = await withPrismaRls(
        prisma,
        (tx: Any) =>
          tx.$queryRawUnsafe(`select ${setting} as t, current_setting('app.workspace', true) as w`),
        options
      );
      for (const rows of [viaDrizzle, viaPrisma])
        assert.deepEqual({ ...(rows as Any)[0] }, { t: hostile, w: 'ws' });
    });
    await noBleed();
  });

  it('foreign keys are verified inside the write, with native column types', async () => {
    const parents = pgTable('fk_parents', {
      id: integer('id').primaryKey(),
      tenantId: text('tenant_id').notNull(),
    });
    const children = pgTable('fk_children', {
      id: uuid('id').primaryKey(),
      tenantId: text('tenant_id').notNull(),
      parentId: integer('parent_id').references(() => parents.id),
    });
    await admin.query(`
      drop table if exists fk_children, fk_parents;
      create table fk_parents(id int primary key, tenant_id text not null);
      create table fk_children(id uuid primary key, tenant_id text not null, parent_id int references fk_parents(id));
      insert into fk_parents values (1, 'A'), (2, 'V');
    `);
    const scoped = createScopedDrizzle(drizzle(admin) as Any) as Any;
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    await withTenant('A', async () => {
      const rows = await scoped
        .insert(children)
        .values([{ id: id(1), parentId: 1 }, { id: id(2), parentId: 2 }, { id: id(3) }])
        .returning();
      assert.deepEqual(
        rows.map((row: Any) => row.parentId),
        [1, null, null]
      );
      const [moved] = await scoped
        .update(children)
        .set({ parentId: 2 })
        .where(eq(children.id, id(1)))
        .returning();
      assert.equal(moved.parentId, null);
      await assert.rejects(async () => scoped.insert(children).values({ id: id(4), parentId: 99 })); // real FK violation
    });
    await admin.query('drop table fk_children, fk_parents');
  });

  it('lookups on a scoped client stay inside the RLS transaction', async () => {
    const found = await withTenant('A', () =>
      withPrismaRls(scopePrisma(prisma) as Any, async (tx: Any) => {
        await assert.rejects(() => tx.$queryRaw`select 1`, RawQueryBlockedError);
        return [
          await tx.rlsNote.findUnique({ where: { id: 'A1' } }),
          await tx.rlsNote.findUnique({ where: { id: 'V1' } }),
        ];
      })
    );
    assert.equal((found as Any)[0].id, 'A1');
    assert.equal((found as Any)[1], null);
  });
});
