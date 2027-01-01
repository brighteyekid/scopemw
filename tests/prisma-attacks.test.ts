import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BypassAuditError,
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
  RawQueryBlockedError,
  assertOwnership,
  createPrismaScopeExtension,
  scopePrisma,
  unsafeBypass,
  withPrismaRls,
  withScope,
  withTenant,
} from '../src/index.js';
import type { BypassMeta, PrismaLikeClient, ViolationEvent } from '../src/types.js';

interface Row {
  id: string;
  tenantId: string;
  workspaceId?: string;
  [key: string]: unknown;
}

interface MockDelegate {
  findMany: (args?: Record<string, unknown>) => Promise<unknown>;
  findFirst: (args?: Record<string, unknown>) => Promise<unknown>;
  findUnique: (args?: Record<string, unknown>) => Promise<unknown>;
  create: (args?: Record<string, unknown>) => Promise<unknown>;
  createMany: (args?: Record<string, unknown>) => Promise<unknown>;
  update: (args?: Record<string, unknown>) => Promise<unknown>;
  updateMany: (args?: Record<string, unknown>) => Promise<unknown>;
  upsert: (args?: Record<string, unknown>) => Promise<unknown>;
  delete: (args?: Record<string, unknown>) => Promise<unknown>;
  deleteMany: (args?: Record<string, unknown>) => Promise<unknown>;
}

interface MockPrismaClient extends PrismaLikeClient {
  invoice: MockDelegate;
  customer: MockDelegate;
  plan: MockDelegate;
  $queryRawUnsafe: (sql: string) => Promise<unknown>;
  $executeRawUnsafe: (sql: string) => Promise<unknown>;
  txTrace: string[];
  db: Record<string, Row[]>;
}

function matchesWhere(row: Record<string, unknown>, where?: Record<string, unknown>): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'AND') {
      const list = Array.isArray(v) ? v : [v];
      if (!list.every((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (k === 'OR') {
      const list = Array.isArray(v) ? v : [v];
      if (!list.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (k === 'NOT') {
      const list = Array.isArray(v) ? v : [v];
      if (list.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const filter = v as Record<string, unknown>;
      if ('equals' in filter && row[k] !== filter.equals) return false;
      if ('in' in filter && Array.isArray(filter.in) && !filter.in.includes(row[k])) return false;
      if ('not' in filter && row[k] === filter.not) return false;
      continue;
    }
    if (row[k] !== v) return false;
  }
  return true;
}

function applySelect(row: Row, select?: Record<string, unknown>): Record<string, unknown> {
  if (!select) return row;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(select)) {
    if (v === true && k in row) {
      out[k] = row[k];
    }
  }
  return out;
}

function createMockPrisma(): MockPrismaClient {
  const db: Record<string, Row[]> = {
    Invoice: [
      {
        id: 'inv_a1',
        tenantId: 'org_attacker',
        workspaceId: 'ws_a',
        amount: 100,
        isPublic: false,
        customerId: 'cust_shared',
        pii: 'OWN-PII',
      },
      {
        id: 'inv_a2',
        tenantId: 'org_attacker',
        workspaceId: 'ws_b',
        amount: 250,
        isPublic: false,
        customerId: 'cust_shared',
        pii: 'WS-B-PII',
      },
      {
        id: 'inv_v1',
        tenantId: 'org_victim',
        workspaceId: 'ws_v',
        amount: 99000,
        isPublic: true,
        pii: 'SSN-999-00-1111',
        customerId: 'cust_victim',
      },
      {
        id: 'inv_v2',
        tenantId: 'org_victim',
        workspaceId: 'ws_v',
        amount: 42000,
        isPublic: false,
        pii: 'SSN-888-00-2222',
        customerId: 'cust_shared',
      },
    ],
    Customer: [
      { id: 'cust_shared', tenantId: 'org_attacker', workspaceId: 'ws_a', name: 'Shared Lookup' },
      { id: 'cust_victim', tenantId: 'org_victim', workspaceId: 'ws_v', name: 'Victim Customer' },
    ],
    Plan: [{ id: 'plan_pro', tenantId: 'global', name: 'Pro Plan' }],
  };

  const txTrace: string[] = [];

  function runRaw(model: string, op: string, args: Record<string, unknown>): unknown {
    const rows = db[model]!;
    const where = args.where as Record<string, unknown> | undefined;
    const include = args.include as Record<string, unknown> | undefined;
    const select = args.select as Record<string, unknown> | undefined;

    // FIX-04: Enforce real Prisma WhereUniqueInput rule on update/delete/upsert
    if (op === 'update' || op === 'delete' || op === 'upsert') {
      if (!where || typeof where.id !== 'string') {
        throw new Error(
          `PrismaClientValidationError: ${model}.${op} requires a top-level unique key (id) in WhereUniqueInput.`
        );
      }
    }

    // FIX-09: Enforce real Prisma rule rejecting { where } on non-nullable to-one include
    if (
      include &&
      include.customer &&
      typeof include.customer === 'object' &&
      'where' in (include.customer as Record<string, unknown>)
    ) {
      throw new Error(
        'PrismaClientValidationError: Unknown argument `where` on to-one relation `customer`.'
      );
    }

    const resolveCustomerRel = (row: Row, relSpec: unknown): Record<string, unknown> | null => {
      const foundCust = db.Customer!.find((c) => c.id === row.customerId) ?? null;
      if (!foundCust) return null;
      if (
        relSpec &&
        typeof relSpec === 'object' &&
        'select' in (relSpec as Record<string, unknown>)
      ) {
        return applySelect(
          foundCust,
          (relSpec as Record<string, unknown>).select as Record<string, unknown>
        );
      }
      return { ...foundCust };
    };

    const attachRelations = (row: Row): Record<string, unknown> => {
      if (select) {
        const out = applySelect(row, select);
        if (select.customer) {
          out.customer = resolveCustomerRel(row, select.customer);
        }
        return out;
      }
      const out: Record<string, unknown> = { ...row };
      if (include?.invoices) {
        const inc = include.invoices;
        const incWhere =
          typeof inc === 'object' && inc !== null
            ? ((inc as Record<string, unknown>).where as Record<string, unknown> | undefined)
            : undefined;
        out.invoices = db.Invoice!.filter(
          (inv) => inv.customerId === row.id && matchesWhere(inv, incWhere)
        );
      }
      if (include?.customer) {
        out.customer = resolveCustomerRel(row, include.customer);
      }
      return out;
    };

    switch (op) {
      case 'findMany':
        return rows.filter((r) => matchesWhere(r, where)).map(attachRelations);
      case 'findFirst':
      case 'findUnique': {
        const found = rows.find((r) => matchesWhere(r, where));
        return found ? attachRelations(found) : null;
      }
      case 'create': {
        const data = args.data as Record<string, unknown>;
        const created: Row = {
          ...(data as Row),
          id: typeof data.id === 'string' ? data.id : `new_${rows.length + 1}`,
        };
        rows.push(created);
        return created;
      }
      case 'createMany': {
        const list = args.data as Record<string, unknown>[];
        for (const item of list) {
          rows.push({
            ...(item as Row),
            id: typeof item.id === 'string' ? item.id : `new_${rows.length + 1}`,
          });
        }
        return { count: list.length };
      }
      case 'update': {
        const idx = rows.findIndex((r) => matchesWhere(r, where));
        if (idx === -1) throw new Error('RecordNotFound');
        rows[idx] = { ...rows[idx]!, ...(args.data as Record<string, unknown>) };
        return rows[idx];
      }
      case 'updateMany': {
        let count = 0;
        for (let i = 0; i < rows.length; i++) {
          if (matchesWhere(rows[i]!, where)) {
            rows[i] = { ...rows[i]!, ...(args.data as Record<string, unknown>) };
            count++;
          }
        }
        return { count };
      }
      case 'upsert': {
        const idx = rows.findIndex((r) => matchesWhere(r, where));
        if (idx === -1) {
          const data = args.create as Record<string, unknown>;
          const created: Row = { ...(data as Row), id: String(where!.id) };
          rows.push(created);
          return created;
        }
        rows[idx] = { ...rows[idx]!, ...(args.update as Record<string, unknown>) };
        return rows[idx];
      }
      case 'delete': {
        const idx = rows.findIndex((r) => matchesWhere(r, where));
        if (idx === -1) throw new Error('RecordNotFound');
        const [removed] = rows.splice(idx, 1);
        return removed;
      }
      case 'deleteMany': {
        const before = rows.length;
        db[model] = rows.filter((r) => !matchesWhere(r, where));
        return { count: before - db[model]!.length };
      }
      default:
        throw new Error(`Unsupported mock op: ${op}`);
    }
  }

  function makeClient(
    ext?: {
      query?: {
        $allModels?: { $allOperations?: (p: any) => Promise<unknown> };
        $allOperations?: (p: any) => Promise<unknown>;
      };
    },
    txTag = 'root'
  ): MockPrismaClient {
    const modelHook = ext?.query?.$allModels?.$allOperations;
    const rootHook = ext?.query?.$allOperations;

    const buildOp =
      (modelName: string, op: string) =>
      async (args: Record<string, unknown> = {}) => {
        txTrace.push(`${txTag}:${modelName}.${op}`);
        const exec = async (finalArgs: Record<string, unknown>) => runRaw(modelName, op, finalArgs);
        if (modelHook) {
          return modelHook({ model: modelName, operation: op, args, query: exec });
        }
        return exec(args);
      };

    const buildDelegate = (modelName: string): MockDelegate => ({
      findMany: buildOp(modelName, 'findMany'),
      findFirst: buildOp(modelName, 'findFirst'),
      findUnique: buildOp(modelName, 'findUnique'),
      create: buildOp(modelName, 'create'),
      createMany: buildOp(modelName, 'createMany'),
      update: buildOp(modelName, 'update'),
      updateMany: buildOp(modelName, 'updateMany'),
      upsert: buildOp(modelName, 'upsert'),
      delete: buildOp(modelName, 'delete'),
      deleteMany: buildOp(modelName, 'deleteMany'),
    });

    return {
      invoice: buildDelegate('Invoice'),
      customer: buildDelegate('Customer'),
      plan: buildDelegate('Plan'),
      txTrace,
      db,
      $queryRawUnsafe: async (sql: string) => {
        const exec = async () => db.Invoice;
        if (rootHook) {
          return rootHook({ operation: '$queryRawUnsafe', args: { sql }, query: exec });
        }
        return exec();
      },
      $executeRawUnsafe: async (sql: string) => {
        const exec = async () => 1;
        if (rootHook) {
          return rootHook({ operation: '$executeRawUnsafe', args: { sql }, query: exec });
        }
        return exec();
      },
      $executeRaw: async (strings: unknown, setting: unknown, value: unknown) => {
        const exec = async () => {
          txTrace.push(`${txTag}:set_config(${String(setting)}=${String(value)})`);
          return 1;
        };
        if (rootHook) {
          return rootHook({
            operation: '$executeRaw',
            args: { strings, setting, value },
            query: exec,
          });
        }
        return exec();
      },
      $transaction: (async (arg: unknown) => {
        if (typeof arg === 'function') {
          const txClient = makeClient(ext, 'tx_conn_1');
          return (arg as (tx: MockPrismaClient) => Promise<unknown>)(txClient);
        }
        return Promise.all(arg as Promise<unknown>[]);
      }) as MockPrismaClient['$transaction'],
      $extends: (extension: Record<string, unknown>) => makeClient(extension as any, txTag),
    };
  }

  return makeClient();
}

describe('Prisma 12-vector BOLA/IDOR attack-defense matrix + P0/P1 regressions', () => {
  const baseConfig = {
    scopedModels: ['Invoice', 'Customer'],
    excludeModels: ['Plan'],
    relationMap: {
      invoices: 'Invoice',
      customer: { model: 'Customer', kind: 'one' as const },
    },
  };

  it('Vector 1: missing where (findMany) leaks without scopemw, auto-scoped with scopemw', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, baseConfig);

    const leaked = (await raw.invoice.findMany()) as Row[];
    assert.equal(leaked.length, 4);

    const safe = (await withTenant('org_attacker', () => guarded.invoice.findMany())) as Row[];
    assert.equal(safe.length, 2);
    assert.ok(safe.every((r) => r.tenantId === 'org_attacker'));
  });

  it('Vector 2: OR clause smuggling leaks without scopemw, blocked by strict AND with scopemw', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, baseConfig);
    const attackWhere = { OR: [{ isPublic: true }, { id: 'inv_v2' }] };

    const leaked = (await raw.invoice.findMany({ where: attackWhere })) as Row[];
    assert.equal(
      leaked.some((r) => r.tenantId === 'org_victim'),
      true
    );

    const safe = (await withTenant('org_attacker', () =>
      guarded.invoice.findMany({ where: attackWhere })
    )) as Row[];
    assert.equal(safe.length, 0);
  });

  it('Vector 3: explicit cross-tenant spoof throws CrossTenantSpoofError (403)', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, baseConfig);

    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          guarded.invoice.findMany({ where: { tenantId: 'org_victim' } })
        ),
      (err: unknown) => err instanceof CrossTenantSpoofError && err.httpStatus === 403
    );
  });

  it('Vector 4: nested include leak is auto-scoped with scopemw', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, baseConfig);

    const leaked = (await raw.customer.findMany({ include: { invoices: true } })) as Array<
      Row & { invoices: Row[] }
    >;
    assert.equal(
      leaked[0]!.invoices.some((i) => i.tenantId === 'org_victim'),
      true
    );

    const safe = (await withTenant('org_attacker', () =>
      guarded.customer.findMany({ include: { invoices: true } })
    )) as Array<Row & { invoices: Row[] }>;
    assert.equal(
      safe[0]!.invoices.every((i) => i.tenantId === 'org_attacker'),
      true
    );
  });

  it('FIX-01 & Vector 5: findUnique defaults to downgrade AND post-check cannot be bypassed when select omits tenantId', async () => {
    const raw = createMockPrisma();
    const defaultGuarded = scopePrisma(raw, baseConfig);
    const postCheckGuarded = scopePrisma(raw, { ...baseConfig, uniqueStrategy: 'post-check' });

    // Default strategy is now 'downgrade' -> returns null safely
    const defaultResult = await withTenant('org_attacker', () =>
      defaultGuarded.invoice.findUnique({
        where: { id: 'inv_v1' },
        select: { id: true, pii: true },
      })
    );
    assert.equal(defaultResult, null);

    // Explicit 'post-check' with select omitting tenantId MUST throw OwnershipMismatchError on victim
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

    // Explicit 'post-check' with own record succeeds AND strips injected tenantId
    const ownResult = (await withTenant('org_attacker', () =>
      postCheckGuarded.invoice.findUnique({
        where: { id: 'inv_a1' },
        select: { id: true, pii: true },
      })
    )) as Record<string, unknown>;
    assert.deepEqual(ownResult, { id: 'inv_a1', pii: 'OWN-PII' });
    assert.equal('tenantId' in ownResult, false);
  });

  it('FIX-04 & Vector 6: update/delete/upsert preserve real Prisma WhereUniqueInput AND block { set } & nested write spoofs', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, baseConfig);

    // Valid own update succeeds under real Prisma WhereUniqueInput validation
    const updated = (await withTenant('org_attacker', () =>
      guarded.invoice.update({ where: { id: 'inv_a1' }, data: { amount: 150 } })
    )) as Row;
    assert.equal(updated.amount, 150);

    // Cross-tenant update fails to find record (RecordNotFound) and does not mutate victim
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          guarded.invoice.update({ where: { id: 'inv_v1' }, data: { amount: 0 } })
        ),
      /RecordNotFound/
    );
    assert.equal(
      ((await raw.invoice.findUnique({ where: { id: 'inv_v1' } })) as Row).amount,
      99000
    );

    // Atomic { set } tenant reassignment throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          guarded.invoice.update({
            where: { id: 'inv_a1' },
            data: { tenantId: { set: 'org_victim' } },
          })
        ),
      CrossTenantSpoofError
    );

    // Nested create spoof inside update throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          guarded.customer.update({
            where: { id: 'cust_shared' },
            data: { invoices: { create: { amount: 99, tenantId: 'org_victim' } } },
          })
        ),
      CrossTenantSpoofError
    );

    // Valid own upsert works with real WhereUniqueInput
    const upserted = (await withTenant('org_attacker', () =>
      guarded.invoice.upsert({
        where: { id: 'inv_new_99' },
        create: { amount: 500 },
        update: { amount: 600 },
      })
    )) as Row;
    assert.equal(upserted.tenantId, 'org_attacker');
  });

  it('FIX-03: secondaryTenantField enforces multi-workspace isolation on reads, filters, and mutations', async () => {
    const raw = createMockPrisma();
    const wsGuarded = scopePrisma(raw, {
      ...baseConfig,
      secondaryTenantField: 'workspaceId',
    });

    await withScope({ tenantId: 'org_attacker', secondaryTenantId: 'ws_a' }, async () => {
      // Only ws_a returned, not ws_b
      const rows = (await wsGuarded.invoice.findMany()) as Row[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.id, 'inv_a1');

      // Spoofing workspaceId in where throws CrossTenantSpoofError
      await assert.rejects(
        () => wsGuarded.invoice.findMany({ where: { workspaceId: 'ws_b' } }),
        CrossTenantSpoofError
      );

      // Reassigning workspaceId in update throws CrossTenantSpoofError
      await assert.rejects(
        () => wsGuarded.invoice.update({ where: { id: 'inv_a1' }, data: { workspaceId: 'ws_b' } }),
        CrossTenantSpoofError
      );
    });
  });

  it('Vector 7 & 8: create spoofing blocked, missing context fails closed, excluded model allowed', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, baseConfig);

    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          guarded.invoice.create({ data: { amount: 50, tenantId: 'org_victim' } })
        ),
      CrossTenantSpoofError
    );

    await assert.rejects(() => guarded.invoice.findMany(), MissingScopeContextError);

    const plans = (await guarded.plan.findMany()) as Row[];
    assert.equal(plans.length, 1);
  });

  it('FIX-05 & Vector 9 & 12: raw SQL blocked, 2-arg unsafeBypass fires config.onBypass once per boundary', async () => {
    const raw = createMockPrisma();
    const configAudited: BypassMeta[] = [];
    const guarded = scopePrisma(raw, {
      ...baseConfig,
      onBypass: (m) => configAudited.push(m),
    });

    await assert.rejects(
      () => withTenant('org_attacker', () => guarded.$queryRawUnsafe('SELECT * FROM invoices')),
      RawQueryBlockedError
    );

    assert.throws(
      () => unsafeBypass({ reason: 'tmp', actor: 'admin' }, () => true),
      BypassAuditError
    );

    // 2-arg unsafeBypass (no inline callback) MUST fire config.onBypass
    await unsafeBypass({ reason: 'annual compliance export', actor: 'admin:chandra' }, async () => {
      await guarded.$queryRawUnsafe('SELECT * FROM invoices');
      await guarded.invoice.findMany();
    });
    assert.equal(configAudited.length, 1);
    assert.equal(configAudited[0]?.actor, 'admin:chandra');
  });

  it('FIX-06 & FIX-R2-01: withPrismaRls works on a guarded client without self-blocking or firing onBypass, while keeping fn(tx) guarded', async () => {
    const raw = createMockPrisma();
    const bypassEvents: BypassMeta[] = [];
    const guarded = scopePrisma(raw, {
      ...baseConfig,
      onBypass: (m) => bypassEvents.push(m),
    });

    // Deprecated postgresRls option on scopePrisma fails loudly at startup
    assert.throws(() => scopePrisma(raw, { ...baseConfig, postgresRls: true }), /withPrismaRls/);

    await withTenant('org_attacker', () =>
      withPrismaRls(guarded, async (tx) => {
        const rows = (await tx.invoice.findMany({ where: { id: 'inv_a1' } })) as Row[];
        assert.equal(rows.length, 1);

        // Raw queries inside user callback MUST still be blocked
        await assert.rejects(
          () => tx.$queryRawUnsafe('SELECT * FROM invoices'),
          RawQueryBlockedError
        );
      })
    );

    // Internal set_config must NOT trigger config.onBypass
    assert.equal(bypassEvents.length, 0);

    assert.deepEqual(raw.txTrace, [
      'tx_conn_1:set_config(app.current_tenant_id=org_attacker)',
      'tx_conn_1:Invoice.findMany',
    ]);
  });

  it('FIX-09 & FIX-R2-02: kind:"one" nested relation with select omitting tenantId verifies ownership and strips injected tenantId', async () => {
    const raw = createMockPrisma();
    const guarded = scopePrisma(raw, {
      scopedModels: ['invoice', 'customer'],
      relationMap: { customer: { model: 'customer', kind: 'one' } },
    });

    // Own customer with select omitting tenantId succeeds AND strips injected tenantId
    const safe = (await withTenant('org_attacker', () =>
      guarded.invoice.findMany({
        where: { id: 'inv_a1' },
        include: { customer: { select: { id: true, name: true } } },
      })
    )) as Array<Row & { customer: Record<string, unknown> }>;

    assert.equal(safe.length, 1);
    assert.deepEqual(safe[0]!.customer, { id: 'cust_shared', name: 'Shared Lookup' });
    assert.equal('tenantId' in safe[0]!.customer, false);

    // Corrupt FK pointing to victim customer with select omitting tenantId MUST throw OwnershipMismatchError
    raw.db.Invoice![0]!.customerId = 'cust_victim';
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          guarded.invoice.findMany({
            where: { id: 'inv_a1' },
            include: { customer: { select: { id: true, name: true } } },
          })
        ),
      OwnershipMismatchError
    );
  });

  it('FIX-R2-03: createPrismaScopeExtension(config) without client preserves top-level unique key on findUnique downgrade fallback', async () => {
    const ext = createPrismaScopeExtension(baseConfig) as {
      query: { $allModels: { $allOperations: (p: any) => Promise<unknown> } };
    };

    let forwardedWhere: unknown;
    await withTenant('org_attacker', () =>
      ext.query.$allModels.$allOperations({
        model: 'Invoice',
        operation: 'findUnique',
        args: { where: { id: 'inv_a1' } },
        query: async (finalArgs: Record<string, unknown>) => {
          forwardedWhere = finalArgs.where;
          return { id: 'inv_a1', tenantId: 'org_attacker' };
        },
      })
    );

    assert.deepEqual(forwardedWhere, {
      id: 'inv_a1',
      AND: [{ tenantId: 'org_attacker' }],
    });
  });

  it('Shadow mode logs violations with stack traces without blocking queries', async () => {
    const raw = createMockPrisma();
    const violations: ViolationEvent[] = [];
    const shadow = scopePrisma(raw, {
      ...baseConfig,
      mode: 'shadow',
      onViolation: (ev) => violations.push(ev),
    });

    await shadow.invoice.findMany();
    await withTenant('org_attacker', () =>
      shadow.invoice.findMany({ where: { tenantId: 'org_victim' } })
    );
    await withTenant('org_attacker', () => shadow.$queryRawUnsafe('SELECT 1'));

    assert.deepEqual(
      violations.map((v) => v.code),
      [
        'MISSING_CONTEXT',
        'CROSS_TENANT_SPOOF',
        'OWNERSHIP_MISMATCH',
        'OWNERSHIP_MISMATCH',
        'RAW_QUERY_BLOCKED',
      ]
    );
    assert.ok(violations.every((v) => v.mode === 'shadow' && typeof v.stack === 'string'));
  });

  it('Vector 11: post-query/cache assertOwnership catches Redis/join cross-tenant leak', () => {
    const poisonedCache = [
      { id: 'inv_a1', tenantId: 'org_attacker' },
      { id: 'inv_v1', tenantId: 'org_victim' },
    ];
    assert.throws(
      () => assertOwnership(poisonedCache, 'tenantId', 'org_attacker'),
      OwnershipMismatchError
    );
  });
});
