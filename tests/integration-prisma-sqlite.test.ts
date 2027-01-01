/* Real Prisma Client against a real SQLite database: no mocks anywhere in this file. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  CrossTenantSpoofError,
  MissingScopeContextError,
  OwnershipMismatchError,
  RawQueryBlockedError,
  scopePrisma,
  unsafeBypass,
  withScope,
  withTenant,
} from '../src/index.js';
import type { ScopeConfig, ViolationEvent } from '../src/types.js';

// The generated client has no types until `prepare-prisma` has run, so it is loaded untyped.

type Any = any;
const dir = path.resolve('node_modules/.scopemw');
const { PrismaClient, Prisma } = createRequire(import.meta.url)(path.join(dir, 'sqlite')) as Any;
const raw: Any = new PrismaClient({
  datasources: { db: { url: `file:${path.join(dir, 'test.db')}` } },
});

const scopedModels = ['Customer', 'Invoice', 'Payment', 'Project'];
const scope = (config: ScopeConfig = {}): Any => scopePrisma(raw, { scopedModels, ...config });
// No relationMap: relations come from the generated schema.
const db = scope();
const asA = <T>(fn: () => T): T => withTenant('A', fn);

const victimState = async (): Promise<string> =>
  JSON.stringify([
    await raw.customer.findMany({ where: { tenantId: 'V' }, orderBy: { id: 'asc' } }),
    await raw.invoice.findMany({ where: { tenantId: 'V' }, orderBy: { id: 'asc' } }),
    await raw.payment.findMany({ where: { tenantId: 'V' }, orderBy: { id: 'asc' } }),
    await raw.project.findMany({ where: { tenantId: 'V' }, orderBy: { id: 'asc' } }),
  ]);

/** The attack must throw or find nothing, and the victim's rows must be byte-identical afterwards. */
async function assertBlocked(
  attack: () => Promise<unknown>,
  errors?: ReadonlyArray<new (...args: never[]) => Error>
): Promise<void> {
  const before = await victimState();
  let result: unknown;
  try {
    result = await asA(attack);
    assert.equal(errors, undefined, 'expected the operation to be rejected');
  } catch (err) {
    if (!(err instanceof Error) || err instanceof assert.AssertionError) throw err;
    if (errors)
      assert.ok(
        errors.some((E) => err instanceof E),
        `unexpected ${err.name}: ${err.message}`
      );
  }
  assert.doesNotMatch(JSON.stringify(result ?? null), /VICTIM|"iv"|"cv"|"pv"/);
  assert.equal(await victimState(), before, 'victim rows changed');
}

describe('Real Prisma + SQLite: tenant isolation', () => {
  before(() => raw.$connect());
  after(() => raw.$disconnect());
  beforeEach(async () => {
    for (const m of ['payment', 'invoice', 'customer', 'project', 'plan', 'tenant'])
      await raw[m].deleteMany();
    await raw.tenant.createMany({
      data: [
        { id: 'A', name: 'a' },
        { id: 'V', name: 'v' },
      ],
    });
    await raw.plan.create({ data: { id: 'pro', name: 'Pro' } });
    await raw.customer.createMany({
      data: [
        { id: 'ca', tenantId: 'A', name: 'own', planId: 'pro' },
        { id: 'cv', tenantId: 'V', name: 'VICTIM', secretNote: 'zebra', planId: 'pro' },
      ],
    });
    await raw.invoice.createMany({
      data: [
        { id: 'ia', tenantId: 'A', amount: 10, customerId: 'ca' },
        { id: 'ib', tenantId: 'A', amount: 500, customerId: 'ca' },
        { id: 'iv', tenantId: 'V', amount: 300, customerId: 'cv', pii: 'VICTIM' },
        // Attached to the attacker's customer by a raw foreign key.
        { id: 'ix', tenantId: 'V', amount: 7, customerId: 'ca', pii: 'VICTIM' },
      ],
    });
    await raw.payment.createMany({
      data: [
        { id: 'pa', tenantId: 'A', amount: 1, invoiceId: 'ia' },
        { id: 'pv', tenantId: 'V', amount: 2, invoiceId: 'iv' },
      ],
    });
    await raw.project.createMany({
      data: [
        { id: 'ja', name: 'own', tenantId: 'A' },
        { id: 'jv', name: 'VICTIM', tenantId: 'V' },
      ],
    });
  });

  describe('legitimate same-tenant queries work', () => {
    const ok: Array<[string, () => Promise<unknown>, unknown]> = [
      [
        'findUnique',
        () => db.invoice.findUnique({ where: { id: 'ia' }, select: { id: true } }),
        { id: 'ia' },
      ],
      [
        'findUnique by compound key',
        () =>
          db.invoice.findUnique({
            where: { id_tenantId: { id: 'ia', tenantId: 'A' } },
            select: { id: true },
          }),
        { id: 'ia' },
      ],
      [
        'findUniqueOrThrow',
        () => db.invoice.findUniqueOrThrow({ where: { id: 'ia' }, select: { id: true } }),
        { id: 'ia' },
      ],
      [
        'findFirst',
        () => db.invoice.findFirst({ where: { amount: 500 }, select: { id: true } }),
        { id: 'ib' },
      ],
      [
        'findFirstOrThrow',
        () => db.invoice.findFirstOrThrow({ where: { amount: 500 }, select: { id: true } }),
        { id: 'ib' },
      ],
      [
        'findMany',
        () => db.invoice.findMany({ orderBy: { id: 'asc' }, select: { id: true } }),
        [{ id: 'ia' }, { id: 'ib' }],
      ],
      ['count', () => db.invoice.count(), 2],
      [
        'aggregate',
        () => db.invoice.aggregate({ _sum: { amount: true } }),
        { _sum: { amount: 510 } },
      ],
      [
        'groupBy',
        () => db.invoice.groupBy({ by: ['customerId'], _count: true }),
        [{ customerId: 'ca', _count: 2 }],
      ],
      [
        'createMany',
        () => db.invoice.createMany({ data: [{ id: 'n1' }, { id: 'n2', tenantId: 'A' }] }),
        { count: 2 },
      ],
      [
        'createManyAndReturn',
        () => db.invoice.createManyAndReturn({ data: [{ id: 'n1' }], select: { tenantId: true } }),
        [{ tenantId: 'A' }],
      ],
      [
        'update',
        () =>
          db.invoice.update({
            where: { id: 'ia' },
            data: { amount: 11 },
            select: { amount: true },
          }),
        { amount: 11 },
      ],
      ['updateMany', () => db.invoice.updateMany({ data: { amount: 1 } }), { count: 2 }],
      [
        'updateManyAndReturn',
        () =>
          db.invoice.updateManyAndReturn({
            where: { id: 'ia' },
            data: { amount: 1 },
            select: { id: true },
          }),
        [{ id: 'ia' }],
      ],
      [
        'upsert (update)',
        () =>
          db.invoice.upsert({
            where: { id: 'ia' },
            create: { id: 'ia' },
            update: { amount: 9 },
            select: { amount: true },
          }),
        { amount: 9 },
      ],
      [
        'upsert (create)',
        () =>
          db.invoice.upsert({
            where: { id: 'nx' },
            create: { id: 'nx' },
            update: {},
            select: { tenantId: true },
          }),
        { tenantId: 'A' },
      ],
      [
        'delete',
        () => db.payment.delete({ where: { id: 'pa' }, select: { id: true } }),
        { id: 'pa' },
      ],
      ['deleteMany', () => db.payment.deleteMany(), { count: 1 }],
      [
        'create with connect',
        () =>
          db.invoice.create({
            data: { id: 'n', customer: { connect: { id: 'ca' } } },
            select: { tenantId: true, customerId: true },
          }),
        { tenantId: 'A', customerId: 'ca' },
      ],
      [
        'nested create',
        () =>
          db.customer.update({
            where: { id: 'ca' },
            data: { invoices: { create: { id: 'nc' } } },
            select: { invoices: { where: { id: 'nc' }, select: { tenantId: true } } },
          }),
        { invoices: [{ tenantId: 'A' }] },
      ],
      [
        'nested set',
        () =>
          db.invoice.update({
            where: { id: 'ib' },
            data: { payments: { set: [{ id: 'pa' }] } },
            select: { payments: { select: { id: true } } },
          }),
        { payments: [{ id: 'pa' }] },
      ],
      [
        'nested to-one update',
        () =>
          db.invoice.update({
            where: { id: 'ia' },
            data: { customer: { update: { name: 'new' } } },
            select: { customer: { select: { name: true } } },
          }),
        { customer: { name: 'new' } },
      ],
      [
        'include to-one without tenantId',
        () =>
          db.invoice.findUnique({
            where: { id: 'ia' },
            select: { customer: { select: { name: true } } },
          }),
        { customer: { name: 'own' } },
      ],
      [
        'omit tenantId',
        () =>
          db.invoice.findUnique({
            where: { id: 'ia' },
            select: { customer: { omit: { tenantId: true, planId: true, secretNote: true } } },
          }),
        { customer: { id: 'ca', name: 'own' } },
      ],
      [
        'fluent API',
        () => db.invoice.findUnique({ where: { id: 'ia' } }).customer({ select: { name: true } }),
        { name: 'own' },
      ],
      [
        'own cursor',
        () =>
          db.invoice.findMany({
            cursor: { id: 'ia' },
            skip: 1,
            orderBy: { id: 'asc' },
            select: { id: true },
          }),
        [{ id: 'ib' }],
      ],
      [
        'every',
        () => db.customer.count({ where: { invoices: { every: { amount: { gte: 10 } } } } }),
        1,
      ],
      [
        'tenantId is a foreign key: scalar create',
        () => db.project.create({ data: { name: 'x' }, select: { tenantId: true } }),
        { tenantId: 'A' },
      ],
      [
        'tenantId is a foreign key: relation create',
        () =>
          db.project.create({
            data: { name: 'x', tenant: { connect: { id: 'A' } } },
            select: { tenantId: true },
          }),
        { tenantId: 'A' },
      ],
      [
        'shared model',
        () => db.plan.findMany({ select: { id: true, _count: true } }),
        [{ id: 'pro', _count: { customers: 1 } }],
      ],
      [
        'JSON-like string is untouched',
        () =>
          db.invoice.update({
            where: { id: 'ia' },
            data: { meta: '{"set":{"tenantId":"V"}}' },
            select: { meta: true },
          }),
        { meta: '{"set":{"tenantId":"V"}}' },
      ],
    ];
    for (const [name, run, expected] of ok) {
      it(name, async () => assert.deepEqual(await asA(run), expected));
    }

    it('special values survive materialization', async () => {
      const day = new Date('2026-01-02T03:04:05Z');
      assert.equal(
        await asA(() => db.invoice.count({ where: { amount: { lt: raw.invoice.fields.amount } } })),
        0
      );
      assert.equal(
        await asA(() => db.invoice.count({ where: { id: Prisma.skip ?? undefined } })),
        2
      );
      assert.ok(day instanceof Date);
    });
  });

  describe('cross-tenant attacks fail closed', () => {
    const spoof = [CrossTenantSpoofError];
    const at: Array<[string, () => Promise<unknown>, typeof spoof?]> = [
      ['findUnique', () => db.invoice.findUnique({ where: { id: 'iv' } })],
      [
        'findUnique compound key',
        () => db.invoice.findUnique({ where: { id_tenantId: { id: 'iv', tenantId: 'V' } } }),
        spoof,
      ],
      [
        'findUniqueOrThrow',
        () => db.invoice.findUniqueOrThrow({ where: { id: 'iv' } }),
        [Error] as never,
      ],
      ['findFirst', () => db.invoice.findFirst({ where: { id: 'iv' } })],
      [
        'findMany OR',
        () => db.invoice.findMany({ where: { OR: [{ id: 'iv' }, { amount: 300 }] } }),
      ],
      [
        'update',
        () => db.invoice.update({ where: { id: 'iv' }, data: { amount: 0 } }),
        [Error] as never,
      ],
      ['updateMany', () => db.invoice.updateMany({ where: { id: 'iv' }, data: { amount: 0 } })],
      ['delete', () => db.invoice.delete({ where: { id: 'iv' } }), [Error] as never],
      ['deleteMany', () => db.invoice.deleteMany({ where: { id: { in: ['iv', 'ix'] } } })],
      [
        'upsert onto victim id',
        () =>
          db.invoice.upsert({ where: { id: 'iv' }, create: { id: 'iv' }, update: { amount: 0 } }),
        [Error] as never,
      ],
      [
        'upsert update reassigns tenant',
        () => db.invoice.upsert({ where: { id: 'ia' }, create: {}, update: { tenantId: 'V' } }),
        spoof,
      ],
      ['create spoof', () => db.invoice.create({ data: { tenantId: 'V' } }), spoof],
      [
        'createMany second row spoofed',
        () => db.invoice.createMany({ data: [{ id: 'n' }, { id: 'm', tenantId: 'V' }] }),
        spoof,
      ],
      [
        'update reassigns tenant',
        () => db.invoice.update({ where: { id: 'ia' }, data: { tenantId: { set: 'V' } } }),
        spoof,
      ],
      [
        'updateMany reassigns tenant',
        () => db.invoice.updateMany({ data: { tenantId: 'V' } }),
        spoof,
      ],
      [
        'reassign through the tenant relation',
        () =>
          db.project.update({ where: { id: 'ja' }, data: { tenant: { connect: { id: 'V' } } } }),
        spoof,
      ],
      [
        'create through the tenant relation',
        () => db.project.create({ data: { name: 'x', tenant: { connect: { id: 'V' } } } }),
        spoof,
      ],
      [
        'assign rows from the tenant side',
        () =>
          db.tenant.update({ where: { id: 'V' }, data: { projects: { connect: { id: 'ja' } } } }),
        spoof,
      ],
      [
        'connect victim parent',
        () => db.invoice.create({ data: { customer: { connect: { id: 'cv' } } } }),
        [Error] as never,
      ],
      [
        'connect victim child',
        () =>
          db.customer.update({
            where: { id: 'ca' },
            data: { invoices: { connect: { id: 'iv' } } },
          }),
        [Error] as never,
      ],
      [
        'nested updateMany hits planted child',
        () =>
          db.customer.update({
            where: { id: 'ca' },
            data: { invoices: { updateMany: { where: {}, data: { amount: 0 } } } },
          }),
      ],
      [
        'nested deleteMany hits planted child',
        () => db.customer.update({ where: { id: 'ca' }, data: { invoices: { deleteMany: {} } } }),
      ],
      [
        'nested create spoof',
        () =>
          db.customer.update({
            where: { id: 'ca' },
            data: { invoices: { create: [{ tenantId: 'V' }] } },
          }),
        spoof,
      ],
      [
        'nested createMany spoof',
        () =>
          db.customer.update({
            where: { id: 'ca' },
            data: { invoices: { createMany: { data: [{}, { tenantId: 'V' }] } } },
          }),
        spoof,
      ],
      [
        'connectOrCreate victim',
        () =>
          db.customer.update({
            where: { id: 'ca' },
            data: { invoices: { connectOrCreate: { where: { id: 'iv' }, create: { id: 'iv' } } } },
          }),
        [Error] as never,
      ],
      ['include planted child', () => db.customer.findMany({ include: { invoices: true } })],
      [
        'filter oracle through a shared model',
        () =>
          db.customer
            .findMany({
              where: {
                plan: { customers: { some: { secretNote: { startsWith: 'z' }, name: 'VICTIM' } } },
              },
              select: { secretNote: true },
            })
            .then((r: unknown[]) => assert.equal(r.length, 0)),
      ],
      [
        'order shared rows by a scoped relation',
        () => db.plan.findMany({ orderBy: { customers: { _count: 'desc' } } }),
        spoof,
      ],
      [
        'include past maxDepth',
        () => {
          let args: Any = { include: { invoices: true } };
          for (let i = 0; i < 8; i++)
            args = { include: { invoices: { include: { customer: args } } } };
          return db.customer.findMany(args);
        },
        spoof,
      ],
      [
        'cyclic args',
        () => {
          const where: Any = {};
          where.AND = where;
          return db.invoice.findMany({ where });
        },
        [Error] as never,
      ],
      ['not', () => db.invoice.findMany({ where: { tenantId: { not: 'V' } } }), spoof],
      ['in', () => db.invoice.findMany({ where: { tenantId: { in: ['A', 'V'] } } }), spoof],
      [
        'equals',
        () => db.invoice.findMany({ where: { AND: { tenantId: { equals: 'V' } } } }),
        spoof,
      ],
      ['gt', () => db.invoice.findMany({ where: { NOT: [{ tenantId: { gt: '' } }] } }), spoof],
      ['null', () => db.invoice.findMany({ where: { tenantId: null } }), spoof],
      [
        'undefined is not a wildcard',
        () => db.invoice.findMany({ where: { tenantId: undefined, amount: 300 } }),
      ],
      ['number', () => db.invoice.findMany({ where: { tenantId: 123 } }), spoof],
    ];
    for (const [name, attack, errors] of at) it(name, () => assertBlocked(attack, errors));

    for (const op of ['$queryRaw', '$executeRaw'] as const) {
      it(op, () => assertBlocked(() => db[op]`select * from Invoice`, [RawQueryBlockedError]));
      it(`${op}Unsafe`, () =>
        assertBlocked(() => db[`${op}Unsafe`]('select * from Invoice'), [RawQueryBlockedError]));
    }

    it('nested to-one writes never reach a victim parent behind a raw foreign key', async () => {
      await raw.invoice.update({ where: { id: 'ia' }, data: { customerId: 'cv' } });
      for (const customer of [
        { update: { name: 'PWNED' } },
        { update: { where: {}, data: { name: 'PWNED' } } },
        { delete: true },
        { upsert: { create: { name: 'x' }, update: { name: 'PWNED' } } },
      ]) {
        await assertBlocked(() => db.invoice.update({ where: { id: 'ia' }, data: { customer } }), [
          Error,
        ] as never);
      }
      await assertBlocked(
        () =>
          db.invoice.findUnique({
            where: { id: 'ia' },
            select: { customer: { select: { name: true } } },
          }),
        [OwnershipMismatchError]
      );
      await assertBlocked(
        () => db.invoice.findUnique({ where: { id: 'ia' } }).customer({ select: { name: true } }),
        [OwnershipMismatchError]
      );
    });

    it('nested set neither attaches nor detaches victim rows', async () => {
      const set = (ids: string[]) => () =>
        db.customer.update({
          where: { id: 'ca' },
          data: { invoices: { set: ids.map((id) => ({ id })) } },
        });
      await assertBlocked(set(['ia']), spoof); // `ix` is planted on this customer and would be detached
      await assertBlocked(
        () => db.plan.update({ where: { id: 'pro' }, data: { customers: { set: [] } } }), // shared parent
        spoof
      );
      const nested = { update: { where: { id: 'ca' }, data: { invoices: { set: [] } } } };
      await assertBlocked(
        () => db.plan.update({ where: { id: 'pro' }, data: { customers: nested } }),
        spoof
      );
      await raw.invoice.delete({ where: { id: 'ix' } });
      await assertBlocked(set(['iv']));
      await asA(set(['ia']));
      assert.equal(await raw.invoice.count({ where: { customerId: 'ca' } }), 1);
    });

    it('raw foreign keys to victim rows are rejected at any depth', async () => {
      const attacks: Array<() => Promise<unknown>> = [
        () => db.invoice.create({ data: { customerId: 'cv' } }),
        () => db.invoice.create({ data: { customerId: 'missing' } }),
        () => db.invoice.createMany({ data: [{ customerId: 'ca' }, { customerId: 'cv' }] }),
        () => db.invoice.update({ where: { id: 'ia' }, data: { customerId: 'cv' } }),
        () => db.invoice.update({ where: { id: 'ia' }, data: { customerId: { set: 'cv' } } }),
        () => db.invoice.updateMany({ data: { customerId: 'cv' } }),
        () => db.invoice.upsert({ where: { id: 'ia' }, create: { customerId: 'cv' }, update: {} }),
        () => db.invoice.upsert({ where: { id: 'ia' }, create: {}, update: { customerId: 'cv' } }),
        () =>
          db.plan.update({
            where: { id: 'pro' },
            data: {
              customers: {
                update: {
                  where: { id: 'ca' },
                  data: {
                    invoices: {
                      updateMany: { where: {}, data: { amount: 1 } },
                      create: { payments: { create: { invoiceId: 'iv' } } },
                    },
                  },
                },
              },
            },
          }),
        () => db.$transaction([db.invoice.create({ data: { customerId: 'cv' } })]),
      ];
      for (const attack of attacks) await assertBlocked(attack, [Error] as never);
      assert.equal(await raw.invoice.count({ where: { tenantId: 'A', customerId: 'cv' } }), 0);
    });

    it('raw foreign keys to own or new rows keep working', async () => {
      await asA(async () => {
        await db.invoice.create({ data: { id: 'f1', customerId: 'ca' } });
        await db.invoice.create({ data: { id: 'f2', customerId: null } });
        await db.invoice.createMany({ data: [{ id: 'f3', customerId: 'ca' }, { id: 'f4' }] });
        await db.customer.create({ data: { name: 'x', planId: 'pro' } }); // shared target
        await db.$transaction([
          db.customer.create({ data: { id: 'cb', name: 'b' } }),
          db.invoice.create({ data: { id: 'f5', customerId: 'cb' } }),
        ]);
        await scope({ strictForeignKeys: true }).invoice.create({
          data: { id: 'f6', customerId: 'ca' },
        });
      });
      assert.equal(
        await raw.invoice.count({ where: { id: { startsWith: 'f' }, tenantId: 'A' } }),
        6
      );
    });

    it('nested to-one upsert creates and updates own rows', async () => {
      const upsert = (id: string) =>
        asA(() =>
          db.invoice.update({
            where: { id },
            data: {
              customer: {
                upsert: { create: { id: 'made', name: 'made' }, update: { name: 'changed' } },
              },
            },
            select: { customer: { select: { name: true, tenantId: true } } },
          })
        );
      assert.deepEqual(await upsert('ia'), { customer: { name: 'changed', tenantId: 'A' } });
      await raw.invoice.create({ data: { id: 'lone', tenantId: 'A' } });
      assert.deepEqual(await upsert('lone'), { customer: { name: 'made', tenantId: 'A' } });
    });

    it('a victim cursor is indistinguishable from a missing one', async () => {
      const page = (id: string) =>
        asA(() =>
          db.invoice.findMany({ cursor: { id }, orderBy: [{ amount: 'asc' }, { id: 'asc' }] })
        );
      // Without the guard this returns the rows above the victim's amount.
      assert.equal(
        (
          await raw.invoice.findMany({
            where: { tenantId: 'A' },
            cursor: { id: 'iv' },
            orderBy: [{ amount: 'asc' }, { id: 'asc' }],
          })
        ).length,
        1
      );
      assert.deepEqual(await page('iv'), []);
      assert.deepEqual(await page('missing'), []);
      const nested = await asA(() =>
        db.customer.findMany({
          select: {
            invoices: { cursor: { id: 'ix' }, orderBy: [{ amount: 'asc' }, { id: 'asc' }] },
          },
        })
      );
      assert.deepEqual(nested, [{ invoices: [] }]);
    });

    it('_count: true does not count planted rows', async () => {
      const rows = await asA(() => db.customer.findMany({ select: { _count: true } }));
      assert.deepEqual(rows, [{ _count: { invoices: 2 } }]);
    });

    it('getters, proxies and class instances are read once', async () => {
      const flip = (): unknown => {
        let reads = 0;
        return Object.defineProperty({ amount: 1 }, 'tenantId', {
          enumerable: true,
          get: () => (reads++ === 0 ? 'A' : 'V'),
        });
      };
      await assertBlocked(() => db.invoice.update({ where: { id: 'ia' }, data: flip() }));
      assert.equal((await raw.invoice.findUnique({ where: { id: 'ia' } })).tenantId, 'A');
      class Dto {
        id = 'ia';
      }
      assert.deepEqual(await asA(() => db.invoice.deleteMany({ where: new Dto() })), { count: 1 });
      const hidden = new Proxy(
        {},
        {
          ownKeys: () => ['tenantId'],
          getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: 'V' }),
          get: () => 'V',
        }
      );
      await assertBlocked(() => db.invoice.findMany({ where: hidden }), spoof);
    });
  });

  describe('context and transactions', () => {
    it('fails closed without a tenant, including through shared models', async () => {
      await assert.rejects(() => db.invoice.findMany(), MissingScopeContextError);
      await assert.rejects(
        () => db.plan.findMany({ include: { customers: true } }),
        MissingScopeContextError
      );
      await assert.rejects(
        () => db.plan.findMany({ where: { customers: { some: {} } } }),
        MissingScopeContextError
      );
      assert.equal((await db.plan.findMany()).length, 1);
    });

    it('lazy queries returned from withTenant run inside the scope', async () => {
      assert.equal(await withTenant('A', () => db.invoice.count()), 2);
    });

    it('batch $transaction keeps the guard and does not hang on findUnique or a rejected query', async () => {
      const [own, victim] = await asA(() =>
        db.$transaction([
          db.invoice.findUnique({ where: { id: 'ia' } }),
          db.invoice.findUnique({ where: { id: 'iv' } }),
        ])
      );
      assert.equal(own.id, 'ia');
      assert.equal(victim, null);
      await assertBlocked(
        () =>
          db.$transaction([
            db.invoice.updateMany({ data: { amount: 0 } }),
            db.invoice.create({ data: { tenantId: 'V' } }),
          ]),
        [CrossTenantSpoofError]
      );
      assert.equal(await raw.invoice.count({ where: { amount: 0 } }), 0, 'batch must roll back');
    });

    it('interactive $transaction sees its own writes, stays guarded and rolls back', async () => {
      const verified = scope();
      await asA(() =>
        verified.$transaction(async (tx: Any) => {
          await tx.customer.create({ data: { id: 'cnew', name: 'n' } });
          assert.equal((await tx.customer.findUnique({ where: { id: 'cnew' } })).tenantId, 'A');
          // The foreign-key check must see the uncommitted parent.
          await tx.invoice.create({ data: { id: 'inew', customerId: 'cnew' } });
          assert.equal(await tx.invoice.findUnique({ where: { id: 'iv' } }), null);
          await assert.rejects(() => tx.$queryRaw`select 1`, RawQueryBlockedError);
        })
      );
      await assert.rejects(
        asA(() =>
          verified.$transaction(async (tx: Any) => {
            await tx.invoice.deleteMany();
            await tx.invoice.create({ data: { customerId: 'cv' } });
          })
        ),
        CrossTenantSpoofError
      );
      assert.equal(await raw.invoice.count({ where: { tenantId: 'A' } }), 3);
    });

    it('unsafeBypass reaches every tenant', async () => {
      assert.equal(
        await unsafeBypass({ reason: 'nightly report', actor: 'cron' }, () => db.invoice.count()),
        4
      );
    });
  });

  describe('configuration variants', () => {
    for (const uniqueStrategy of ['strict', 'post-check'] as const) {
      it(`uniqueStrategy: ${uniqueStrategy}`, async () => {
        const c = scope({ uniqueStrategy });
        const select = { amount: true };
        assert.deepEqual(await asA(() => c.invoice.findUnique({ where: { id: 'ia' }, select })), {
          amount: 10,
        });
        await assertBlocked(
          async () =>
            assert.equal(await c.invoice.findUnique({ where: { id: 'iv' }, select }), null),
          uniqueStrategy === 'post-check' ? ([OwnershipMismatchError] as never) : undefined
        );
      });
    }

    it('actor scoping also covers relations', async () => {
      await raw.payment.createMany({
        data: [
          { id: 'p1', tenantId: 'A', userId: 'u1', invoiceId: 'ib' },
          { id: 'p2', tenantId: 'A', userId: 'u2', invoiceId: 'ib' },
        ],
      });
      const c = scope({ actorField: 'userId', actorScopedModels: ['Payment'] });
      const as = <T>(actorId: string | undefined, fn: () => T): T =>
        withScope({ tenantId: 'A', actorId }, fn);
      const payments = { select: { id: true } };
      assert.deepEqual(await as('u1', () => c.payment.findMany(payments)), [{ id: 'p1' }]);
      assert.deepEqual(
        await as('u1', () => c.invoice.findUnique({ where: { id: 'ib' }, select: { payments } })),
        { payments: [{ id: 'p1' }] }
      );
      await as('u1', () =>
        c.invoice.update({
          where: { id: 'ib' },
          data: {
            payments: { updateMany: { where: {}, data: { amount: 99 } }, create: { id: 'p3' } },
          },
        })
      );
      assert.equal((await raw.payment.findUnique({ where: { id: 'p2' } })).amount, 0);
      assert.equal((await raw.payment.findUnique({ where: { id: 'p3' } })).userId, 'u1');
      await assert.rejects(
        () => as(undefined, () => c.invoice.findMany({ include: { payments: true } })),
        MissingScopeContextError
      );
    });

    it('shadow mode reports foreign rows and leaves the result alone', async () => {
      const events: ViolationEvent[] = [];
      const c = scope({ mode: 'shadow', onViolation: (e) => events.push(e) });
      const count = async (run: () => Promise<unknown>): Promise<number> => {
        events.length = 0;
        await asA(run);
        return events.length;
      };
      assert.equal(
        await count(async () => assert.equal((await c.invoice.findMany()).length, 4)),
        2
      );
      assert.equal(await count(() => c.invoice.findUnique({ where: { id: 'iv' } })), 1);
      assert.equal(
        await count(() =>
          c.customer.findUnique({ where: { id: 'ca' }, include: { invoices: true } })
        ),
        1
      );
      assert.equal(await count(() => c.invoice.findUnique({ where: { id: 'ia' } })), 0);
    });

    it('a shadow root operation still enforces models set to enforce', async () => {
      const events: ViolationEvent[] = [];
      const c = scope({
        mode: 'shadow',
        modelModes: { Invoice: 'enforce' },
        onViolation: (e) => events.push(e),
      });
      const rows = await asA(() =>
        c.customer.findMany({ where: { id: 'ca' }, include: { invoices: true } })
      );
      assert.deepEqual(rows[0].invoices.map((i: Any) => i.id).sort(), ['ia', 'ib']);
      await asA(() => c.customer.findMany({ where: { tenantId: 'V' } }));
      assert.deepEqual(
        events.map((e) => [e.code, e.mode]),
        [
          ['CROSS_TENANT_SPOOF', 'shadow'],
          ['OWNERSHIP_MISMATCH', 'shadow'],
        ]
      );
    });
  });
});
