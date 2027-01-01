/* Twelve cross-tenant attacks against a real Prisma Client and SQLite database, then hot-path latency. */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getScopeContext, ScopeError, scopePrisma, withTenant } from '../src/index.js';
import type { PrismaLikeClient, ViolationEvent } from '../src/types.js';

type Any = any;
const dir = path.resolve('node_modules/.scopemw');
const file = path.join(dir, 'bench.db');
fs.copyFileSync(path.join(dir, 'test.db'), file);
const { PrismaClient } = createRequire(import.meta.url)(path.join(dir, 'sqlite')) as Any;
const raw: Any = new PrismaClient({ datasources: { db: { url: `file:${file}` } } });

async function seed(): Promise<void> {
  for (const m of ['payment', 'invoice', 'customer', 'project', 'plan', 'tenant'])
    await raw[m].deleteMany();
  await raw.customer.createMany({
    data: [
      { id: 'ca', tenantId: 'attacker', name: 'own' },
      { id: 'cv', tenantId: 'victim', name: 'VICTIM' },
    ],
  });
  await raw.invoice.createMany({
    data: [
      { id: 'ia', tenantId: 'attacker', customerId: 'ca' },
      // Corrupt foreign keys in both directions: only a tenant check stops these from being followed.
      { id: 'ib', tenantId: 'attacker', customerId: 'cv' },
      { id: 'iv', tenantId: 'victim', customerId: 'cv', pii: 'VICTIM', isPublic: true },
      { id: 'ix', tenantId: 'victim', customerId: 'ca', pii: 'VICTIM' },
    ],
  });
}
const victimRows = async (): Promise<string> =>
  JSON.stringify([
    await raw.customer.findMany({ where: { tenantId: 'victim' }, orderBy: { id: 'asc' } }),
    await raw.invoice.findMany({ where: { tenantId: 'victim' }, orderBy: { id: 'asc' } }),
  ]);

/** The usual blog-post snippet: merge tenantId into `where` on everything that takes one. */
function applyNaiveExtension(client: Any): Any {
  return client.$extends({
    query: {
      $allModels: {
        async $allOperations({ operation, args, query }: Any) {
          const tenantId = getScopeContext()?.tenantId;
          if (!tenantId || operation.startsWith('create')) return query(args);
          return query({ ...args, where: { ...args?.where, tenantId } });
        },
      },
    },
  });
}

const asAttacker = <T>(fn: () => T): T => withTenant('attacker', fn);
const VECTORS: ReadonlyArray<[string, (db: Any) => Promise<unknown>]> = [
  ['Missing `where` on `findMany()`', (db) => asAttacker(() => db.invoice.findMany())],
  [
    '`OR` clause smuggling',
    (db) =>
      asAttacker(() => db.invoice.findMany({ where: { OR: [{ isPublic: true }, { id: 'ix' }] } })),
  ],
  [
    'Explicit spoof (`tenantId: "victim"`)',
    (db) => asAttacker(() => db.invoice.findMany({ where: { tenantId: 'victim' } })),
  ],
  [
    '`NOT: { tenantId: "attacker" }`',
    (db) => asAttacker(() => db.invoice.findMany({ where: { NOT: { tenantId: 'attacker' } } })),
  ],
  [
    'Nested to-many `include`',
    (db) => asAttacker(() => db.customer.findMany({ include: { invoices: true } })),
  ],
  [
    '`findUnique` by a foreign ID',
    (db) =>
      asAttacker(() =>
        db.invoice.findUnique({ where: { id: 'iv' }, select: { id: true, pii: true } })
      ),
  ],
  [
    '`update` by a foreign ID',
    (db) => asAttacker(() => db.invoice.update({ where: { id: 'iv' }, data: { amount: 1 } })),
  ],
  [
    'Tenant reassignment (`{ set }`)',
    (db) =>
      asAttacker(() =>
        db.invoice.update({ where: { id: 'ia' }, data: { tenantId: { set: 'victim' } } })
      ),
  ],
  [
    '`create` with a foreign `tenantId`',
    (db) => asAttacker(() => db.invoice.create({ data: { id: 'new', tenantId: 'victim' } })),
  ],
  ['No tenant context (background job)', (db) => db.invoice.findMany()],
  [
    'Raw SQL (`$queryRawUnsafe`)',
    (db) => asAttacker(() => db.$queryRawUnsafe('SELECT id, pii FROM Invoice')),
  ],
  [
    'Nested to-one without `tenantId` (corrupt FK)',
    (db) =>
      asAttacker(() =>
        db.invoice.findMany({
          where: { id: 'ib' },
          select: { id: true, customer: { select: { name: true } } },
        })
      ),
  ],
];

type Outcome = 'BLOCKED' | 'LEAKED';

/** Leaked means a victim value came back, or the set of victim rows changed. */
async function attack(client: Any, run: (db: Any) => Promise<unknown>): Promise<Outcome> {
  await seed();
  const before = await victimRows();
  let result: unknown;
  try {
    result = await run(client);
  } catch (err) {
    const notFound = (err as { code?: string }).code === 'P2025';
    if (!(err instanceof ScopeError) && !notFound) throw err;
  }
  const leaked = /victim/i.test(JSON.stringify(result ?? null)) || (await victimRows()) !== before;
  return leaked ? 'LEAKED' : 'BLOCKED';
}

async function measureHotPath(
  label: string,
  fn: () => Promise<void>,
  warmup = 10_000,
  iterations = 100_000
): Promise<{ label: string; medianNs: number; p95Ns: number; p99Ns: number }> {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = new Float64Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn();
    samples[i] = (performance.now() - t0) * 1_000_000;
  }
  samples.sort();
  return {
    label,
    medianNs: Math.round(samples[Math.floor(iterations * 0.5)]!),
    p95Ns: Math.round(samples[Math.floor(iterations * 0.95)]!),
    p99Ns: Math.round(samples[Math.floor(iterations * 0.99)]!),
  };
}

async function main(): Promise<void> {
  const cfg = { scopedModels: ['Invoice', 'Customer', 'Payment', 'Project'] };
  const violations: ViolationEvent[] = [];
  const clients = {
    raw,
    naive: applyNaiveExtension(raw),
    enforce: scopePrisma(raw, cfg),
    shadow: scopePrisma(raw, { ...cfg, mode: 'shadow', onViolation: (ev) => violations.push(ev) }),
  };
  const blocked = { raw: 0, naive: 0, enforce: 0 };

  console.log('\n### Attack matrix (real Prisma Client + SQLite)\n');
  console.log(
    '| # | Attack | Plain Prisma | Naive `$extends` | `scopemw` (enforce) | `scopemw` (shadow) |'
  );
  console.log('| ---: | :--- | :--- | :--- | :--- | :--- |');
  for (const [i, [name, run]] of VECTORS.entries()) {
    const row: string[] = [];
    for (const key of ['raw', 'naive', 'enforce'] as const) {
      const outcome = await attack(clients[key], run);
      if (outcome === 'BLOCKED') blocked[key]++;
      row.push(outcome);
    }
    violations.length = 0;
    await attack(clients.shadow, run);
    row.push(violations.length > 0 ? 'REPORTED' : 'NOT REPORTED');
    console.log(`| ${i + 1} | ${name} | ${row.join(' | ')} |`);
  }
  console.log(
    `| | **Blocked** | **${blocked.raw}/12** | **${blocked.naive}/12** | **${blocked.enforce}/12** | |`
  );
  await raw.$disconnect();

  // Hooks only, no database: what the guard itself costs
  const noopClient: PrismaLikeClient & Record<string, Any> = {
    $extends: (ext: Any) => ({
      invoice: {
        findMany: (args: Record<string, unknown>) =>
          ext.query.$allModels.$allOperations({
            model: 'Invoice',
            operation: 'findMany',
            args,
            query: async () => [],
          }),
      },
    }),
  };
  const sample = { where: { OR: [{ status: 'OPEN' }, { amount: 500 }] } };
  console.log('\n### Hook latency (10,000 warmup / 100,000 measured)\n');
  console.log('| Implementation | Median | p95 | p99 |\n| :--- | ---: | ---: | ---: |');
  for (const [label, client] of [
    ['Naive `$extends`', applyNaiveExtension(noopClient)],
    ['`scopemw` (enforce)', scopePrisma(noopClient, cfg) as Any],
  ] as const) {
    const s = await asAttacker(() => measureHotPath(label, () => client.invoice.findMany(sample)));
    console.log(`| ${s.label} | ${s.medianNs} ns | ${s.p95Ns} ns | ${s.p99Ns} ns |`);
  }

  if (blocked.enforce !== VECTORS.length) process.exitCode = 1;
}

await main();
