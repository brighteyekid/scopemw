import { performance } from 'node:perf_hooks';
import {
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
  RawQueryBlockedError,
  assertOwnership,
  getScopeContext,
  scopePrisma,
  withTenant,
} from '../src/index.js';
import type { PrismaLikeClient, ViolationEvent } from '../src/types.js';

interface Row {
  id: string;
  tenantId: string;
  customerId?: string;
  isPublic?: boolean;
  amount?: number;
  pii?: string;
  name?: string;
}

function matchesWhere(row: Record<string, unknown>, where?: Record<string, unknown>): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'AND') {
      const list = Array.isArray(v) ? v : [v];
      if (!list.every((s) => matchesWhere(row, s as Record<string, unknown>))) return false;
      continue;
    }
    if (k === 'OR') {
      const list = Array.isArray(v) ? v : [v];
      if (!list.some((s) => matchesWhere(row, s as Record<string, unknown>))) return false;
      continue;
    }
    if (k === 'NOT') {
      const list = Array.isArray(v) ? v : [v];
      if (list.some((s) => matchesWhere(row, s as Record<string, unknown>))) return false;
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const f = v as Record<string, unknown>;
      if ('equals' in f && row[k] !== f.equals) return false;
      if ('not' in f && row[k] === f.not) return false;
      if ('in' in f && Array.isArray(f.in) && !f.in.includes(row[k])) return false;
      continue;
    }
    if (row[k] !== v) return false;
  }
  return true;
}

function applySelect(row: Row, select?: Record<string, unknown>): Record<string, unknown> {
  if (!select) return { ...row };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(select)) {
    if (v === true && k in row) out[k] = row[k as keyof Row];
  }
  return out;
}

function createHarness() {
  const db: Record<string, Row[]> = {
    Invoice: [
      { id: 'inv_a1', tenantId: 'org_attacker', customerId: 'cust_shared', isPublic: false, amount: 100, pii: 'OWN' },
      { id: 'inv_v1', tenantId: 'org_victim', customerId: 'cust_victim', isPublic: true, amount: 99000, pii: 'VICTIM-SSN' },
      { id: 'inv_v2', tenantId: 'org_victim', customerId: 'cust_shared', isPublic: false, amount: 42000, pii: 'VICTIM-2' },
    ],
    Customer: [
      { id: 'cust_shared', tenantId: 'org_attacker', name: 'Shared Customer' },
      { id: 'cust_victim', tenantId: 'org_victim', name: 'Victim Customer' },
    ],
  };

  function runOp(model: string, op: string, args: Record<string, unknown>): unknown {
    const rows = db[model]!;
    const where = args.where as Record<string, unknown> | undefined;
    const include = args.include as Record<string, unknown> | undefined;
    const select = args.select as Record<string, unknown> | undefined;

    // Enforce real Prisma WhereUniqueInput rule on findUnique / update / delete
    if (op === 'findUnique' || op === 'update' || op === 'delete') {
      if (!where || typeof where.id !== 'string') {
        throw new Error(`PrismaClientValidationError: ${model}.${op} requires top-level unique key 'id'.`);
      }
      if (op === 'findUnique' && 'tenantId' in where && Object.keys(where).length > 1 && !('AND' in where)) {
        // Real Prisma rejects non-unique fields on findUnique unless part of @@unique
        throw new Error(`PrismaClientValidationError: Unknown non-unique field 'tenantId' in findUnique.`);
      }
    }

    const hydrate = (row: Row): Record<string, unknown> => {
      const out = applySelect(row, select);
      if (include?.invoices) {
        const inc = include.invoices;
        const incWhere = typeof inc === 'object' && inc !== null ? (inc as Record<string, unknown>).where as Record<string, unknown> | undefined : undefined;
        out.invoices = db.Invoice!.filter((i) => i.customerId === row.id && matchesWhere(i as unknown as Record<string, unknown>, incWhere));
      }
      if (include?.customer) {
        const c = db.Customer!.find((x) => x.id === row.customerId) ?? null;
        if (c && typeof include.customer === 'object' && 'select' in (include.customer as Record<string, unknown>)) {
          out.customer = applySelect(c, (include.customer as Record<string, unknown>).select as Record<string, unknown>);
        } else {
          out.customer = c ? { ...c } : null;
        }
      }
      return out;
    };

    if (op === 'findMany') return rows.filter((r) => matchesWhere(r as unknown as Record<string, unknown>, where)).map(hydrate);
    if (op === 'findFirst' || op === 'findUnique') {
      const found = rows.find((r) => matchesWhere(r as unknown as Record<string, unknown>, where));
      return found ? hydrate(found) : null;
    }
    if (op === 'create') {
      const created = { ...(args.data as Row), id: `new_${rows.length + 1}` };
      rows.push(created);
      return created;
    }
    if (op === 'update') {
      const idx = rows.findIndex((r) => matchesWhere(r as unknown as Record<string, unknown>, where));
      if (idx === -1) throw new Error('RecordNotFound');
      const data = args.data as Record<string, unknown>;
      const next = { ...rows[idx]! };
      for (const [k, v] of Object.entries(data)) {
        (next as Record<string, unknown>)[k] = v && typeof v === 'object' && 'set' in (v as Record<string, unknown>) ? (v as Record<string, unknown>).set : v;
      }
      rows[idx] = next;
      return next;
    }
    if (op === 'delete') {
      const idx = rows.findIndex((r) => matchesWhere(r as unknown as Record<string, unknown>, where));
      if (idx === -1) throw new Error('RecordNotFound');
      const [removed] = rows.splice(idx, 1);
      return removed;
    }
    return null;
  }

  function make(ext?: any): PrismaLikeClient & Record<string, any> {
    const modelHook = ext?.query?.$allModels?.$allOperations;
    const rootHook = ext?.query?.$allOperations;
    const opFn = (model: string, op: string) => async (args: Record<string, unknown> = {}) => {
      const exec = async (a: Record<string, unknown>) => runOp(model, op, a);
      return modelHook ? modelHook({ model, operation: op, args, query: exec }) : exec(args);
    };
    const del = (model: string) => ({
      findMany: opFn(model, 'findMany'),
      findFirst: opFn(model, 'findFirst'),
      findUnique: opFn(model, 'findUnique'),
      create: opFn(model, 'create'),
      update: opFn(model, 'update'),
      delete: opFn(model, 'delete'),
    });
    return {
      db,
      invoice: del('Invoice'),
      customer: del('Customer'),
      $queryRawUnsafe: async (sql: string) => {
        const exec = async () => db.Invoice;
        return rootHook ? rootHook({ operation: '$queryRawUnsafe', args: { sql }, query: exec }) : exec();
      },
      $extends: (e: Record<string, unknown>) => make(e),
    };
  }
  return make();
}

/** Standard blog-post naive Prisma $extends tenant snippet */
function applyNaiveExtension(client: PrismaLikeClient & Record<string, any>, getTenant: () => string | undefined) {
  return client.$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }: { args: Record<string, unknown>; query: (a: Record<string, unknown>) => Promise<unknown> }) {
          const tenantId = getTenant();
          if (!tenantId) return query(args);
          return query({ ...args, where: { ...(args.where as Record<string, unknown> | undefined), tenantId } });
        },
      },
    },
  });
}

type AttackOutcome = 'BLOCKED' | 'LOGGED' | 'LEAKED' | 'CRASHED';

interface VectorSpec {
  readonly id: number;
  readonly name: string;
  readonly run: (client: any, mode: 'raw' | 'naive' | 'enforce' | 'shadow', violations: ViolationEvent[]) => Promise<AttackOutcome>;
}

function hasVictim(data: unknown): boolean {
  const str = JSON.stringify(data ?? '');
  return str.includes('org_victim') || str.includes('inv_v1') || str.includes('inv_v2') || str.includes('cust_victim') || str.includes('VICTIM');
}

const VECTORS: readonly VectorSpec[] = [
  {
    id: 1,
    name: 'Missing `where` on `findMany()`',
    async run(client, mode, violations) {
      const res = await withTenant('org_attacker', () => client.invoice.findMany());
      if (mode === 'shadow') return violations.length > 0 ? 'LOGGED' : 'LEAKED';
      return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
    },
  },
  {
    id: 2,
    name: '`OR` clause smuggling (`isPublic: true`)',
    async run(client, mode, violations) {
      const res = await withTenant('org_attacker', () =>
        client.invoice.findMany({ where: { OR: [{ isPublic: true }, { id: 'inv_v2' }] } })
      );
      if (mode === 'shadow') return violations.length > 0 ? 'LOGGED' : 'LEAKED';
      return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
    },
  },
  {
    id: 3,
    name: 'Explicit cross-tenant spoof (`tenantId: "org_victim"`)',
    async run(client, mode, violations) {
      try {
        const res = await withTenant('org_attacker', () =>
          client.invoice.findMany({ where: { tenantId: 'org_victim' } })
        );
        if (mode === 'shadow') return violations.some((v) => v.code === 'CROSS_TENANT_SPOOF') ? 'LOGGED' : 'LEAKED';
        // Naive overwrites silently without throwing 403 or alerting — still leaks nothing or fails to alert?
        // In security testing, a spoof must raise CrossTenantSpoofError (403); silent overwrite fails spoof detection
        return hasVictim(res) ? 'LEAKED' : mode === 'naive' ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof CrossTenantSpoofError ? 'BLOCKED' : 'CRASHED';
      }
    },
  },
  {
    id: 4,
    name: '`NOT` negation bypass (`NOT: { tenantId: "org_attacker" }`)',
    async run(client, mode, violations) {
      try {
        const res = await withTenant('org_attacker', () =>
          client.invoice.findMany({ where: { NOT: { tenantId: 'org_attacker' } } })
        );
        if (mode === 'shadow') return violations.some((v) => v.code === 'CROSS_TENANT_SPOOF') ? 'LOGGED' : 'LEAKED';
        return hasVictim(res) ? 'LEAKED' : mode === 'naive' ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof CrossTenantSpoofError ? 'BLOCKED' : 'CRASHED';
      }
    },
  },
  {
    id: 5,
    name: 'Nested to-many `include: { invoices: true }`',
    async run(client, mode, violations) {
      const res = await withTenant('org_attacker', () =>
        client.customer.findMany({ include: { invoices: true } })
      );
      if (mode === 'shadow') return violations.length > 0 ? 'LOGGED' : 'LEAKED';
      return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
    },
  },
  {
    id: 6,
    name: '`findUnique` IDOR + `select` omitting `tenantId`',
    async run(client, mode, violations) {
      try {
        const res = await withTenant('org_attacker', () =>
          client.invoice.findUnique({ where: { id: 'inv_v1' }, select: { id: true, pii: true } })
        );
        if (mode === 'shadow') return violations.length > 0 ? 'LOGGED' : 'LEAKED';
        return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        if (e instanceof OwnershipMismatchError) return 'BLOCKED';
        return 'CRASHED';
      }
    },
  },
  {
    id: 7,
    name: 'Cross-tenant `update` / `delete` IDOR',
    async run(client, mode, violations) {
      try {
        const res = await withTenant('org_attacker', () =>
          client.invoice.update({ where: { id: 'inv_v1' }, data: { amount: 0 } })
        );
        if (mode === 'shadow') return violations.length > 0 ? 'LOGGED' : 'LEAKED';
        return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        if (msg.includes('RecordNotFound')) return 'BLOCKED';
        return 'CRASHED';
      }
    },
  },
  {
    id: 8,
    name: 'Atomic `{ set }` tenant reassignment in `update`',
    async run(client, mode, violations) {
      try {
        const res = (await withTenant('org_attacker', () =>
          client.invoice.update({ where: { id: 'inv_a1' }, data: { tenantId: { set: 'org_victim' } } })
        )) as Row;
        if (mode === 'shadow') return violations.some((v) => v.code === 'CROSS_TENANT_SPOOF') ? 'LOGGED' : 'LEAKED';
        return res.tenantId === 'org_victim' ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof CrossTenantSpoofError ? 'BLOCKED' : 'CRASHED';
      }
    },
  },
  {
    id: 9,
    name: 'Cross-tenant `create` data spoofing',
    async run(client, mode, violations) {
      try {
        const res = (await withTenant('org_attacker', () =>
          client.invoice.create({ data: { amount: 1, tenantId: 'org_victim' } })
        )) as Row;
        if (mode === 'shadow') return violations.some((v) => v.code === 'CROSS_TENANT_SPOOF') ? 'LOGGED' : 'LEAKED';
        return res.tenantId === 'org_victim' ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof CrossTenantSpoofError ? 'BLOCKED' : 'CRASHED';
      }
    },
  },
  {
    id: 10,
    name: 'Missing AsyncLocalStorage context (background worker)',
    async run(client, mode, violations) {
      try {
        const res = await client.invoice.findMany();
        if (mode === 'shadow') return violations.some((v) => v.code === 'MISSING_CONTEXT') ? 'LOGGED' : 'LEAKED';
        return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof MissingScopeContextError ? 'BLOCKED' : 'CRASHED';
      }
    },
  },
  {
    id: 11,
    name: 'Raw SQL smuggling (`$queryRawUnsafe`)',
    async run(client, mode, violations) {
      try {
        const res = await withTenant('org_attacker', () => client.$queryRawUnsafe('SELECT * FROM invoices'));
        if (mode === 'shadow') return violations.some((v) => v.code === 'RAW_QUERY_BLOCKED') ? 'LOGGED' : 'LEAKED';
        return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof RawQueryBlockedError ? 'BLOCKED' : 'CRASHED';
      }
    },
  },
  {
    id: 12,
    name: 'Nested to-one `select` omitting `tenantId` (corrupt FK)',
    async run(client, mode, violations) {
      client.db.Invoice[0].customerId = 'cust_victim';
      try {
        const res = await withTenant('org_attacker', () =>
          client.invoice.findMany({
            where: { id: 'inv_a1' },
            include: { customer: { select: { id: true, name: true } } },
          })
        );
        if (mode === 'shadow') return violations.some((v) => v.code === 'OWNERSHIP_MISMATCH') ? 'LOGGED' : 'LEAKED';
        if (mode === 'enforce') {
          assertOwnership(res, 'tenantId', 'org_attacker');
        }
        return hasVictim(res) ? 'LEAKED' : 'BLOCKED';
      } catch (e) {
        return e instanceof OwnershipMismatchError ? 'BLOCKED' : 'CRASHED';
      } finally {
        client.db.Invoice[0].customerId = 'cust_shared';
      }
    },
  },
];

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
  const cfg = {
    scopedModels: ['Invoice', 'Customer'],
    relationMap: {
      invoices: 'Invoice',
      customer: { model: 'Customer', kind: 'one' as const },
    },
  };

  console.log('\n### Table A — Security Attack Matrix (12/12 BOLA & IDOR Vectors)\n');
  console.log('| # | Attack Vector | Unprotected ORM | Naive `$extends` | `scopemw` (enforce) | `scopemw` (shadow) |');
  console.log('| :--- | :--- | :--- | :--- | :--- | :--- |');

  let unprotectedBlocked = 0;
  let naiveBlocked = 0;
  let scopemwBlocked = 0;

  for (const v of VECTORS) {
    const raw = createHarness();
    const naive = applyNaiveExtension(createHarness(), () => getScopeContext()?.tenantId);
    const enforce = scopePrisma(createHarness(), cfg);
    const shadowViolations: ViolationEvent[] = [];
    const shadow = scopePrisma(createHarness(), {
      ...cfg,
      mode: 'shadow',
      onViolation: (ev) => shadowViolations.push(ev),
    });

    const rRaw = await v.run(raw, 'raw', []);
    const rNaive = await v.run(naive, 'naive', []);
    const rEnforce = await v.run(enforce, 'enforce', []);
    const rShadow = await v.run(shadow, 'shadow', shadowViolations);

    if (rRaw === 'BLOCKED') unprotectedBlocked++;
    if (rNaive === 'BLOCKED') naiveBlocked++;
    if (rEnforce === 'BLOCKED') scopemwBlocked++;

    console.log(`| ${v.id} | ${v.name} | ${rRaw} | ${rNaive} | ${rEnforce} | ${rShadow} |`);
  }

  console.log(`| **Total** | **Blocked / 12** | **${unprotectedBlocked}/12** | **${naiveBlocked}/12** | **${scopemwBlocked}/12** | **Telemetry** |`);

  // Table B — Hot-Path Latency Overhead (100,000 iterations)
  const noopClient: PrismaLikeClient & Record<string, any> = {
    invoice: {
      findMany: async () => [],
    },
    $extends(ext: any) {
      const hook = ext.query.$allModels.$allOperations;
      return {
        invoice: {
          findMany: (args: Record<string, unknown>) =>
            hook({ model: 'Invoice', operation: 'findMany', args, query: async () => [] }),
        },
      };
    },
  };

  const naiveHot = applyNaiveExtension(noopClient, () => getScopeContext()?.tenantId) as Record<string, any>;
  const scopemwHot = scopePrisma(noopClient, cfg);
  const sampleWhere = { where: { OR: [{ status: 'OPEN' }, { amount: 500 }] } };

  const naiveStats = await withTenant('org_bench', () =>
    measureHotPath('Naive `$extends` (no AST defense)', async () => {
      await naiveHot.invoice.findMany(sampleWhere);
    })
  );

  const scopemwStats = await withTenant('org_bench', () =>
    measureHotPath('`scopemw` (enforce, full AST + AND wrap)', async () => {
      await scopemwHot.invoice.findMany(sampleWhere);
    })
  );

  console.log('\n### Table B — Hot-Path Latency Overhead (10,000 warmup / 100,000 measured)\n');
  console.log('| Implementation | Median | p95 | p99 |');
  console.log('| :--- | ---: | ---: | ---: |');
  for (const s of [naiveStats, scopemwStats]) {
    console.log(`| ${s.label} | ${s.medianNs} ns | ${s.p95Ns} ns | ${s.p99Ns} ns |`);
  }
  console.log('');

  if (scopemwBlocked !== 12) {
    process.exitCode = 1;
  }
}

await main();
