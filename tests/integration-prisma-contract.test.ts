import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OwnershipMismatchError,
  RawQueryBlockedError,
  createPrismaScopeExtension,
  scopePrisma,
  withPrismaRls,
  withTenant,
} from '../src/index.js';
import type { BypassMeta, PrismaLikeClient } from '../src/types.js';

interface ContractRow {
  id: string;
  tenantId: string;
  customerId?: string;
  pii?: string;
  name?: string;
  amount?: number;
}

/**
 * Strict Prisma v5/v6/v7 runtime contract harness:
 * - Enforces PrismaClientValidationError if findUnique/update/delete/upsert lack top-level `id`
 * - Enforces PrismaClientValidationError if a non-nullable to-one include (`customer`) receives `where`
 * - Applies explicit `select` projection strictly at both root and nested relation levels
 * - Routes `$executeRaw` and `$queryRawUnsafe` through `$allOperations` just like real Prisma
 */
function createStrictPrismaContractHarness() {
  const db: Record<string, ContractRow[]> = {
    Invoice: [
      {
        id: 'inv_a1',
        tenantId: 'org_attacker',
        customerId: 'cust_a1',
        amount: 500,
        pii: 'OWN-PII',
      },
      {
        id: 'inv_v1',
        tenantId: 'org_victim',
        customerId: 'cust_v1',
        amount: 90000,
        pii: 'VICTIM-PII',
      },
    ],
    Customer: [
      { id: 'cust_a1', tenantId: 'org_attacker', name: 'Attacker Inc' },
      { id: 'cust_v1', tenantId: 'org_victim', name: 'Victim Inc' },
    ],
  };

  const trace: string[] = [];

  const matches = (row: Record<string, unknown>, where?: Record<string, unknown>): boolean => {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (k === 'AND') {
        const list = Array.isArray(v) ? v : [v];
        if (!list.every((s) => matches(row, s as Record<string, unknown>))) return false;
        continue;
      }
      if (k === 'OR') {
        const list = Array.isArray(v) ? v : [v];
        if (!list.some((s) => matches(row, s as Record<string, unknown>))) return false;
        continue;
      }
      if (row[k] !== v) return false;
    }
    return true;
  };

  const project = (row: ContractRow, select?: Record<string, unknown>): Record<string, unknown> => {
    if (!select) return { ...row };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(select)) {
      if (v === true && k in row) out[k] = row[k as keyof ContractRow];
    }
    return out;
  };

  const runStrict = (model: string, op: string, args: Record<string, unknown>): unknown => {
    const rows = db[model]!;
    const where = args.where as Record<string, unknown> | undefined;
    const include = args.include as Record<string, unknown> | undefined;
    const select = args.select as Record<string, unknown> | undefined;

    if (op === 'findUnique' || op === 'update' || op === 'delete' || op === 'upsert') {
      if (!where || typeof where.id !== 'string') {
        throw new Error(
          `PrismaClientValidationError: ${model}.${op} requires top-level unique key 'id' outside AND.`
        );
      }
    }

    const checkToOneWhere = (map?: Record<string, unknown>) => {
      if (
        map?.customer &&
        typeof map.customer === 'object' &&
        'where' in (map.customer as Record<string, unknown>)
      ) {
        throw new Error(
          'PrismaClientValidationError: Unknown argument `where` on to-one relation `customer`.'
        );
      }
    };
    checkToOneWhere(include);
    checkToOneWhere(select);

    const hydrate = (row: ContractRow): Record<string, unknown> => {
      const base = project(row, select);
      const custSpec = include?.customer ?? select?.customer;
      if (custSpec) {
        const found = db.Customer!.find((c) => c.id === row.customerId) ?? null;
        if (
          found &&
          typeof custSpec === 'object' &&
          'select' in (custSpec as Record<string, unknown>)
        ) {
          base.customer = project(
            found,
            (custSpec as Record<string, unknown>).select as Record<string, unknown>
          );
        } else {
          base.customer = found ? { ...found } : null;
        }
      }
      return base;
    };

    if (op === 'findMany')
      return rows
        .filter((r) => matches(r as unknown as Record<string, unknown>, where))
        .map(hydrate);
    if (op === 'findFirst' || op === 'findUnique') {
      const found = rows.find((r) => matches(r as unknown as Record<string, unknown>, where));
      return found ? hydrate(found) : null;
    }
    if (op === 'update') {
      const idx = rows.findIndex((r) => matches(r as unknown as Record<string, unknown>, where));
      if (idx === -1) throw new Error('RecordNotFound');
      rows[idx] = { ...rows[idx]!, ...(args.data as Partial<ContractRow>) };
      return hydrate(rows[idx]!);
    }
    if (op === 'delete') {
      const idx = rows.findIndex((r) => matches(r as unknown as Record<string, unknown>, where));
      if (idx === -1) throw new Error('RecordNotFound');
      const [removed] = rows.splice(idx, 1);
      return hydrate(removed!);
    }
    if (op === 'upsert') {
      const idx = rows.findIndex((r) => matches(r as unknown as Record<string, unknown>, where));
      if (idx === -1) {
        const created = { ...(args.create as ContractRow), id: String(where!.id) };
        rows.push(created);
        return hydrate(created);
      }
      rows[idx] = { ...rows[idx]!, ...(args.update as Partial<ContractRow>) };
      return hydrate(rows[idx]!);
    }
    throw new Error(`Unsupported op: ${op}`);
  };

  function make(ext?: any, conn = 'root'): PrismaLikeClient & Record<string, any> {
    const modelHook = ext?.query?.$allModels?.$allOperations;
    const rootHook = ext?.query?.$allOperations;

    const opFn =
      (model: string, op: string) =>
      async (args: Record<string, unknown> = {}) => {
        trace.push(`${conn}:${model}.${op}`);
        const exec = async (a: Record<string, unknown>) => runStrict(model, op, a);
        return modelHook ? modelHook({ model, operation: op, args, query: exec }) : exec(args);
      };

    const delegate = (model: string) => ({
      findMany: opFn(model, 'findMany'),
      findFirst: opFn(model, 'findFirst'),
      findUnique: opFn(model, 'findUnique'),
      update: opFn(model, 'update'),
      delete: opFn(model, 'delete'),
      upsert: opFn(model, 'upsert'),
    });

    return {
      db,
      trace,
      invoice: delegate('Invoice'),
      customer: delegate('Customer'),
      $executeRaw: async (strings: unknown, setting: unknown, val: unknown) => {
        const exec = async () => {
          trace.push(`${conn}:set_config(${String(setting)}=${String(val)})`);
          return 1;
        };
        return rootHook
          ? rootHook({ operation: '$executeRaw', args: { strings, setting, val }, query: exec })
          : exec();
      },
      $queryRawUnsafe: async (sql: string) => {
        const exec = async () => db.Invoice;
        return rootHook
          ? rootHook({ operation: '$queryRawUnsafe', args: { sql }, query: exec })
          : exec();
      },
      $transaction: (async (fn: (tx: PrismaLikeClient) => Promise<unknown>) =>
        fn(make(ext, 'tx_1'))) as PrismaLikeClient['$transaction'],
      $extends: (e: Record<string, unknown>) => make(e, conn),
    };
  }

  return make();
}

describe('Strict Prisma v5/v6/v7 Runtime Contract Tests', () => {
  const cfg = {
    scopedModels: ['Invoice', 'Customer'],
    relationMap: { customer: { model: 'Customer', kind: 'one' as const } },
  };

  it('passes strict WhereUniqueInput validation for findUnique (with & without client), update, delete, and upsert', async () => {
    const raw = createStrictPrismaContractHarness();
    const guarded = scopePrisma(raw, cfg);

    // 1. findUnique via createPrismaScopeExtension(cfg) WITHOUT client keeps top-level id
    const noClientGuarded = raw.$extends(createPrismaScopeExtension(cfg)) as Record<string, any>;
    const found = await withTenant('org_attacker', () =>
      noClientGuarded.invoice.findUnique({ where: { id: 'inv_a1' } })
    );
    assert.equal((found as ContractRow).id, 'inv_a1');

    // 2. update + upsert + delete all pass strict top-level id validation
    await withTenant('org_attacker', async () => {
      const upd = (await guarded.invoice.update({
        where: { id: 'inv_a1' },
        data: { amount: 777 },
      })) as ContractRow;
      assert.equal(upd.amount, 777);

      const ups = (await guarded.invoice.upsert({
        where: { id: 'inv_temp' },
        create: { amount: 10 },
        update: { amount: 20 },
      })) as ContractRow;
      assert.equal(ups.tenantId, 'org_attacker');

      const del = (await guarded.invoice.delete({ where: { id: 'inv_temp' } })) as ContractRow;
      assert.equal(del.id, 'inv_temp');
    });
  });

  it('injects, verifies, and strips tenantId for BOTH findUnique post-check select and kind:"one" nested select', async () => {
    const raw = createStrictPrismaContractHarness();
    const postCheckGuarded = scopePrisma(raw, { ...cfg, uniqueStrategy: 'post-check' });

    // Own record with select omitting tenantId on BOTH root and nested to-one customer
    const own = (await withTenant('org_attacker', () =>
      postCheckGuarded.invoice.findUnique({
        where: { id: 'inv_a1' },
        select: { id: true, pii: true, customer: { select: { id: true, name: true } } },
      })
    )) as Record<string, unknown>;

    assert.deepEqual(own, {
      id: 'inv_a1',
      pii: 'OWN-PII',
      customer: { id: 'cust_a1', name: 'Attacker Inc' },
    });
    assert.equal('tenantId' in own, false);
    assert.equal('tenantId' in (own.customer as Record<string, unknown>), false);

    // Victim root record caught even though select omitted tenantId
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          postCheckGuarded.invoice.findUnique({
            where: { id: 'inv_v1' },
            select: { id: true, pii: true },
          })
        ),
      OwnershipMismatchError
    );

    // Victim nested to-one customer caught even though nested select omitted tenantId
    raw.db.Invoice[0].customerId = 'cust_v1';
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          postCheckGuarded.invoice.findMany({
            where: { id: 'inv_a1' },
            include: { customer: { select: { id: true } } },
          })
        ),
      OwnershipMismatchError
    );
  });

  it('withPrismaRls(guardedDb, ...) runs set_config without RawQueryBlockedError or onBypass, while blocking raw SQL inside fn(tx)', async () => {
    const raw = createStrictPrismaContractHarness();
    const bypasses: BypassMeta[] = [];
    const guarded = scopePrisma(raw, { ...cfg, onBypass: (m) => bypasses.push(m) });

    await withTenant('org_attacker', () =>
      withPrismaRls(guarded, async (tx) => {
        const rows = (await tx.invoice.findMany()) as ContractRow[];
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.id, 'inv_a1');

        await assert.rejects(
          () => tx.$queryRawUnsafe('SELECT * FROM invoices'),
          RawQueryBlockedError
        );
      })
    );

    assert.equal(bypasses.length, 0);
    assert.deepEqual(raw.trace, [
      'tx_1:set_config(app.current_tenant_id=org_attacker)',
      'tx_1:Invoice.findMany',
    ]);
  });
});
