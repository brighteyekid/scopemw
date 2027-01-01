import { serve } from '@hono/node-server';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { Hono } from 'hono';
import { createScopedDrizzle } from 'scopemw/drizzle';
import { honoScopeMiddleware } from 'scopemw/hono';

const invoices = sqliteTable('invoices', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  title: text('title').notNull(),
});

const sqlite = new Database(':memory:');
sqlite.exec(`
  create table invoices (id text primary key, tenant_id text not null, title text not null);
  insert into invoices values ('inv_a', 'acme', 'Acme invoice'), ('inv_g', 'globex', 'Globex invoice');
`);
const db = createScopedDrizzle(drizzle(sqlite));

// Stand-in for your session or JWT check. Never take the tenant from a header the client controls.
const sessions = new Map([
  ['token-acme', 'acme'],
  ['token-globex', 'globex'],
]);
const resolveTenant = (c) => sessions.get(c.req.header('authorization')?.replace('Bearer ', ''));

const app = new Hono();
app.use(honoScopeMiddleware({ resolveTenant }));

// No handler mentions the tenant: scopemw adds it to every query.
app.get('/invoices', async (c) => c.json(await db.select().from(invoices)));
app.get('/invoices/:id', async (c) => {
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(eq(invoices.id, c.req.param('id')));
  return invoice ? c.json(invoice) : c.json({ error: 'Not found' }, 404);
});
app.post('/invoices', async (c) => {
  const body = await c.req.json();
  const [invoice] = await db.insert(invoices).values(body).returning();
  return c.json(invoice, 201);
});
app.onError((err, c) => c.json({ error: err.code ?? 'INTERNAL' }, err.httpStatus ?? 500));

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, ({ port }) =>
  console.log(`Listening on http://localhost:${port}`)
);
