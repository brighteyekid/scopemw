import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CrossTenantSpoofError, createPrismaScopeExtension, withTenant } from '../src/index.js';
import type { PrismaLikeClient, PrismaQueryHookParams, ScopeConfig } from '../src/types.js';

function createHarness(config: ScopeConfig, client?: PrismaLikeClient) {
  const ext = createPrismaScopeExtension(config, client);
  const queryMap = ext.query as {
    $allModels: {
      $allOperations: (params: PrismaQueryHookParams) => Promise<unknown>;
    };
  };
  const hook = queryMap.$allModels.$allOperations;

  async function run(
    model: string,
    operation: string,
    args: Record<string, unknown>
  ): Promise<{ result: unknown; capturedArgs: Record<string, unknown> | undefined }> {
    let capturedArgs: Record<string, unknown> | undefined;
    const params: PrismaQueryHookParams = {
      model,
      operation,
      args,
      query: async (nextArgs: Record<string, unknown>) => {
        capturedArgs = nextArgs;
        return { ok: true };
      },
    };
    const result = await hook(params);
    return { result, capturedArgs };
  }

  return { run };
}

describe('Adversarial Security: Prisma Nested Writes, Relation Filter Oracles & Read-Path Extras', () => {
  const baseConfig: ScopeConfig = {
    scopedModels: ['Invoice', 'Payment', 'Customer'],
    relationMap: {
      invoice: { model: 'Invoice', kind: 'one' },
      payments: { model: 'Payment', kind: 'many' },
      customer: { model: 'Customer', kind: 'one' },
      invoices: { model: 'Invoice', kind: 'many' },
    },
  };

  it('Payment.create with invoice.connect injects active tenantId into connect predicate', async () => {
    const { run } = createHarness(baseConfig);
    const { capturedArgs } = await withTenant('org_attacker', () =>
      run('Payment', 'create', {
        data: {
          amount: 100,
          invoice: { connect: { id: 'inv_VICTIM' } },
        },
      })
    );

    const data = capturedArgs?.data as Record<string, any>;
    assert.equal(data.tenantId, 'org_attacker');
    assert.deepEqual(data.invoice.connect, {
      id: 'inv_VICTIM',
      AND: [{ tenantId: 'org_attacker' }],
    });
  });

  it('Payment.create with invoice.connectOrCreate scopes BOTH where and create, and blocks spoofed create.tenantId', async () => {
    const { run } = createHarness(baseConfig);

    const { capturedArgs } = await withTenant('org_attacker', () =>
      run('Payment', 'create', {
        data: {
          amount: 100,
          invoice: {
            connectOrCreate: {
              where: { id: 'inv_VICTIM' },
              create: { amount: 1 },
            },
          },
        },
      })
    );

    const coc = (capturedArgs?.data as Record<string, any>).invoice.connectOrCreate;
    assert.deepEqual(coc.where, {
      id: 'inv_VICTIM',
      AND: [{ tenantId: 'org_attacker' }],
    });
    assert.equal(coc.create.amount, 1);
    assert.equal(coc.create.tenantId, 'org_attacker');

    // Spoofed create.tenantId must throw CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Payment', 'create', {
            data: {
              amount: 100,
              invoice: {
                connectOrCreate: {
                  where: { id: 'inv_VICTIM' },
                  create: { amount: 1, tenantId: 'org_victim' },
                },
              },
            },
          })
        ),
      CrossTenantSpoofError
    );
  });

  it('Invoice.update with payments.connect (array) injects org_attacker into each connect target', async () => {
    const { run } = createHarness(baseConfig);
    const { capturedArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'update', {
        where: { id: 'inv_a1' },
        data: {
          payments: { connect: [{ id: 'pay_VICTIM' }] },
        },
      })
    );

    const connectArr = (capturedArgs?.data as Record<string, any>).payments.connect;
    assert.equal(Array.isArray(connectArr), true);
    assert.deepEqual(connectArr[0], {
      id: 'pay_VICTIM',
      AND: [{ tenantId: 'org_attacker' }],
    });
  });

  it('Invoice.update with payments.set injects org_attacker into each set target', async () => {
    const { run } = createHarness(baseConfig, {
      invoice: { findUnique: async () => null },
    } as unknown as PrismaLikeClient);
    const { capturedArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'update', {
        where: { id: 'inv_a1' },
        data: {
          payments: { set: [{ id: 'pay_VICTIM' }] },
        },
      })
    );

    const setArr = (capturedArgs?.data as Record<string, any>).payments.set;
    assert.equal(Array.isArray(setArr), true);
    assert.deepEqual(setArr[0], {
      id: 'pay_VICTIM',
      AND: [{ tenantId: 'org_attacker' }],
    });
  });

  it('Invoice.update with payments.disconnect injects org_attacker into every target, including disconnect: true', async () => {
    const { run } = createHarness(baseConfig);

    const { capturedArgs: arrArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'update', {
        where: { id: 'inv_a1' },
        data: {
          payments: { disconnect: [{ id: 'pay_VICTIM' }] },
        },
      })
    );
    const discArr = (arrArgs?.data as Record<string, any>).payments.disconnect;
    assert.equal(Array.isArray(discArr), true);
    assert.deepEqual(discArr[0], {
      id: 'pay_VICTIM',
      AND: [{ tenantId: 'org_attacker' }],
    });

    const { capturedArgs: boolArgs } = await withTenant('org_attacker', () =>
      run('Payment', 'update', {
        where: { id: 'pay_a1' },
        data: {
          invoice: { disconnect: true },
        },
      })
    );
    assert.deepEqual((boolArgs?.data as Record<string, any>).invoice.disconnect, {
      tenantId: 'org_attacker',
    });
  });

  it('Unmapped relation nested writes (not listed in relationMap) are still guarded automatically', async () => {
    const { run } = createHarness({
      scopedModels: ['Invoice', 'Payment'],
      relationMap: {}, // intentionally empty
    });

    const { capturedArgs: connArgs } = await withTenant('org_attacker', () =>
      run('Payment', 'create', {
        data: {
          amount: 50,
          unmappedInvoice: { connect: { id: 'inv_VICTIM' } },
        },
      })
    );
    assert.deepEqual((connArgs?.data as Record<string, any>).unmappedInvoice.connect, {
      id: 'inv_VICTIM',
      AND: [{ tenantId: 'org_attacker' }],
    });

    const { capturedArgs: createArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'create', {
        data: {
          amount: 50,
          unmappedItems: { create: { amount: 1 } },
        },
      })
    );
    assert.equal(
      (createArgs?.data as Record<string, any>).unmappedItems.create.tenantId,
      'org_attacker'
    );

    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'create', {
            data: {
              amount: 50,
              unmappedItems: { create: { amount: 1, tenantId: 'org_victim' } },
            },
          })
        ),
      CrossTenantSpoofError
    );
  });

  it('Relation filter oracles: customer.is and invoices.some inject org_attacker inside relation filter', async () => {
    const { run } = createHarness(baseConfig);

    const { capturedArgs: isArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'findMany', {
        where: {
          customer: { is: { secretNote: { startsWith: 'a' } } },
        },
      })
    );
    const isWhere = (isArgs?.where as Record<string, any>).AND[0].customer.is;
    assert.deepEqual(isWhere, {
      AND: [{ secretNote: { startsWith: 'a' } }, { tenantId: 'org_attacker' }],
    });

    // is: null must remain untouched
    const { capturedArgs: isNullArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'findMany', {
        where: {
          customer: { is: null },
        },
      })
    );
    assert.equal((isNullArgs?.where as Record<string, any>).AND[0].customer.is, null);

    const { capturedArgs: someArgs } = await withTenant('org_attacker', () =>
      run('Customer', 'findMany', {
        where: {
          invoices: { some: { pii: { contains: '999' } } },
        },
      })
    );
    const someWhere = (someArgs?.where as Record<string, any>).AND[0].invoices.some;
    assert.deepEqual(someWhere, {
      AND: [{ pii: { contains: '999' } }, { tenantId: 'org_attacker' }],
    });
  });

  it('Read-path extras & write-path spoofs: cursor, groupBy, operators, OR, undefined/null, __proto__, lowercase model, createMany, update set', async () => {
    const { run } = createHarness(baseConfig);

    // A cursor cannot be verified without the client, and would reveal where the victim row sorts
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'findMany', { cursor: { id: 'inv_VICTIM' }, take: 5 })
        ),
      CrossTenantSpoofError
    );

    // groupBy wraps where with active tenantId
    const { capturedArgs: groupByArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'groupBy', { by: ['customerId'] })
    );
    assert.deepEqual(groupByArgs?.where, { tenantId: 'org_attacker' });

    // tenantId: { not: 'org_attacker' } throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'findMany', { where: { tenantId: { not: 'org_attacker' } } })
        ),
      CrossTenantSpoofError
    );

    // tenantId: { in: ['org_attacker', 'org_victim'] } throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'findMany', {
            where: { tenantId: { in: ['org_attacker', 'org_victim'] } },
          })
        ),
      CrossTenantSpoofError
    );

    // OR-wrapped spoof throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'findMany', { where: { OR: [{ id: '1' }, { tenantId: 'org_victim' }] } })
        ),
      CrossTenantSpoofError
    );

    // tenantId: undefined is safely wrapped with active tenantId; tenantId: null throws CrossTenantSpoofError
    const { capturedArgs: undefArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'findMany', { where: { tenantId: undefined } })
    );
    assert.deepEqual((undefArgs?.where as Record<string, any>).AND[1], {
      tenantId: 'org_attacker',
    });

    await assert.rejects(
      () =>
        withTenant('org_attacker', () => run('Invoice', 'findMany', { where: { tenantId: null } })),
      CrossTenantSpoofError
    );

    // __proto__ pollution attempt in JSON-parsed payload throws CrossTenantSpoofError and never pollutes Object.prototype
    const protoPayload = JSON.parse(
      '{"where":{"__proto__":{"tenantId":"org_victim"},"id":"inv_1"}}'
    ) as Record<string, unknown>;
    await assert.rejects(
      () => withTenant('org_attacker', () => run('Invoice', 'findMany', protoPayload)),
      CrossTenantSpoofError
    );
    assert.equal(({} as Record<string, unknown>).tenantId, undefined);

    // Lowercase model name 'invoice' is still matched case-insensitively
    const { capturedArgs: lowerArgs } = await withTenant('org_attacker', () =>
      run('invoice', 'findMany', { where: { id: 'inv_1' } })
    );
    assert.deepEqual(lowerArgs?.where, {
      AND: [{ id: 'inv_1' }, { tenantId: 'org_attacker' }],
    });

    // createMany spoof inside array throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'createMany', {
            data: [{ amount: 10 }, { amount: 20, tenantId: 'org_victim' }],
          })
        ),
      CrossTenantSpoofError
    );

    // update & updateMany { set: 'org_victim' } tenant reassignment throws CrossTenantSpoofError
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'update', {
            where: { id: 'inv_a1' },
            data: { tenantId: { set: 'org_victim' } },
          })
        ),
      CrossTenantSpoofError
    );
    await assert.rejects(
      () =>
        withTenant('org_attacker', () =>
          run('Invoice', 'updateMany', {
            where: { id: 'inv_a1' },
            data: { tenantId: { set: 'org_victim' } },
          })
        ),
      CrossTenantSpoofError
    );
  });

  it('Prisma to-one shorthand relation filter (without is:) injects active tenantId into customer predicate', async () => {
    const { run } = createHarness(baseConfig);
    const { capturedArgs } = await withTenant('org_attacker', () =>
      run('Invoice', 'findMany', {
        where: {
          customer: { secretNote: { startsWith: 'a' } },
        },
      })
    );
    const custWhere = (capturedArgs?.where as Record<string, any>).AND[0].customer;
    assert.deepEqual(custWhere, {
      AND: [{ secretNote: { startsWith: 'a' } }, { tenantId: 'org_attacker' }],
    });
  });

  it('Nested include where clause runs guardRelationFiltersInWhere on deeper customer.is relation filter', async () => {
    const { run } = createHarness(baseConfig);
    const { capturedArgs } = await withTenant('org_attacker', () =>
      run('Customer', 'findMany', {
        include: {
          invoices: {
            where: {
              customer: { is: { secretNote: { startsWith: 'a' } } },
            },
          },
        },
      })
    );
    const nestedCustomerIs = (capturedArgs?.include as Record<string, any>).invoices.where.AND[0]
      .customer.is;
    assert.deepEqual(nestedCustomerIs, {
      AND: [{ secretNote: { startsWith: 'a' } }, { tenantId: 'org_attacker' }],
    });
  });
});
