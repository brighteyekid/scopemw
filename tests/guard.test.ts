import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertOwnership,
  guardMutationData,
  guardNestedRelations,
  guardWriteData,
  inspectWhereForSpoofing,
  isModelScoped,
  resolveScopeConfig,
  wrapWhereStrict,
  wrapWhereUniqueStrict,
} from '../src/guard.js';
import { CrossTenantSpoofError, OwnershipMismatchError } from '../src/errors.js';
import type { ViolationEvent } from '../src/types.js';

describe('guard engine', () => {
  describe('inspectWhereForSpoofing', () => {
    it('allows clean filters and matching tenantId (direct, equals, in)', () => {
      assert.equal(inspectWhereForSpoofing(undefined, 'tenantId', 'org_a').spoofed, false);
      assert.equal(inspectWhereForSpoofing({ id: 'inv_1' }, 'tenantId', 'org_a').spoofed, false);
      assert.equal(
        inspectWhereForSpoofing({ tenantId: 'org_a' }, 'tenantId', 'org_a').spoofed,
        false
      );
      assert.equal(
        inspectWhereForSpoofing({ tenantId: undefined }, 'tenantId', 'org_a').spoofed,
        false
      );
      assert.equal(
        inspectWhereForSpoofing({ tenantId: { equals: 'org_a' } }, 'tenantId', 'org_a').spoofed,
        false
      );
      assert.equal(
        inspectWhereForSpoofing({ tenantId: { in: ['org_a'] } }, 'tenantId', 'org_a').spoofed,
        false
      );
      assert.equal(
        inspectWhereForSpoofing({ tenantId: { in: [] } }, 'tenantId', 'org_a').spoofed,
        false
      );
    });

    it('detects direct, nested OR/AND/NOT, and operator-based spoofs', () => {
      const spoofs: unknown[] = [
        { tenantId: 'org_victim' },
        { tenantId: null },
        { tenantId: 42 },
        { tenantId: { equals: 'org_victim' } },
        { tenantId: { in: ['org_a', 'org_victim'] } },
        { tenantId: { in: 'org_a' } },
        { tenantId: { not: 'org_a' } },
        { tenantId: { notIn: ['org_a'] } },
        { tenantId: { gt: 'org_a' } },
        { tenantId: { gte: 'org_a' } },
        { tenantId: { lt: 'org_z' } },
        { tenantId: { lte: 'org_z' } },
        { tenantId: { startsWith: 'org_' } },
        { tenantId: { endsWith: '_victim' } },
        { tenantId: { contains: 'victim' } },
        { tenantId: { search: 'victim' } },
        { tenantId: { customOp: 'org_a' } },
        { tenantId: new Date() },
        { OR: [{ isPublic: true }, { tenantId: 'org_victim' }] },
        { AND: [{ status: 'OPEN' }, { NOT: { tenantId: 'org_a' } }] },
        { invoices: { some: { tenantId: 'org_victim' } } },
        JSON.parse('{"__proto__":{"tenantId":"org_victim"}}'),
      ];

      for (const payload of spoofs) {
        const res = inspectWhereForSpoofing(payload, 'tenantId', 'org_a');
        assert.equal(res.spoofed, true, `Expected spoof for payload: ${JSON.stringify(payload)}`);
      }
    });

    it('FIX-02: fails CLOSED when filter nesting exceeds maxDepth', () => {
      let deep: Record<string, unknown> = { tenantId: 'org_victim' };
      for (let i = 0; i < 15; i++) {
        deep = { AND: [deep] };
      }
      const res = inspectWhereForSpoofing(deep, 'tenantId', 'org_a', 12);
      assert.equal(res.spoofed, true);
      assert.match(res.reason ?? '', /maxDepth/);
    });

    it('FIX-03: detects secondaryTenantField spoofing including operators and NOT', () => {
      assert.equal(
        inspectWhereForSpoofing(
          { workspaceId: 'ws_b' },
          'tenantId',
          'org_a',
          12,
          'workspaceId',
          'ws_a'
        ).spoofed,
        true
      );
      assert.equal(
        inspectWhereForSpoofing(
          { NOT: { workspaceId: 'ws_a' } },
          'tenantId',
          'org_a',
          12,
          'workspaceId',
          'ws_a'
        ).spoofed,
        true
      );
      assert.equal(
        inspectWhereForSpoofing(
          { workspaceId: 'ws_a' },
          'tenantId',
          'org_a',
          12,
          'workspaceId',
          'ws_a'
        ).spoofed,
        false
      );
    });

    it('handles circular references and built-ins safely without hanging', () => {
      const circular: Record<string, unknown> = {
        status: 'ACTIVE',
        createdAt: new Date(),
        rx: /abc/,
        buf: Buffer.from('x'),
      };
      circular.self = circular;
      circular.arr = [circular];
      assert.equal(inspectWhereForSpoofing(circular, 'tenantId', 'org_a').spoofed, false);
    });
  });

  describe('wrapWhereStrict & wrapWhereUniqueStrict', () => {
    it('returns bare tenant predicate when where is empty/undefined', () => {
      assert.deepEqual(wrapWhereStrict(undefined, 'tenantId', 'org_a'), { tenantId: 'org_a' });
      assert.deepEqual(wrapWhereStrict({}, 'tenantId', 'org_a'), { tenantId: 'org_a' });
      assert.deepEqual(wrapWhereStrict({}, 'tenantId', 'org_a', 'workspaceId', 'ws_1'), {
        tenantId: 'org_a',
        workspaceId: 'ws_1',
      });
    });

    it('wraps OR smuggling in strict AND without mutating caller input', () => {
      const original = { id: '1', OR: [{ isPublic: true }, { id: 'victim_id' }] };
      const snapshot = structuredClone(original);
      const wrapped = wrapWhereStrict(original, 'tenantId', 'org_a');

      assert.deepEqual(original, snapshot);
      assert.deepEqual(wrapped, {
        AND: [original, { tenantId: 'org_a' }],
      });
    });

    it('FIX-04: wrapWhereUniqueStrict preserves top-level unique key outside AND', () => {
      assert.deepEqual(wrapWhereUniqueStrict({ id: 'inv_1' }, 'tenantId', 'org_a'), {
        id: 'inv_1',
        AND: [{ tenantId: 'org_a' }],
      });
      assert.deepEqual(
        wrapWhereUniqueStrict({ id: 'inv_1', AND: [{ status: 'OPEN' }] }, 'tenantId', 'org_a'),
        {
          id: 'inv_1',
          AND: [{ status: 'OPEN' }, { tenantId: 'org_a' }],
        }
      );
    });

    it('strips prototype pollution keys when cloning', () => {
      const polluted = JSON.parse('{"id":"1","__proto__":{"isAdmin":true}}') as Record<
        string,
        unknown
      >;
      const wrapped = wrapWhereStrict(polluted, 'tenantId', 'org_a');
      const inner = (wrapped.AND as Record<string, unknown>[])[0]!;
      assert.equal(Object.prototype.hasOwnProperty.call(inner, '__proto__'), false);
      assert.equal(inner.id, '1');
    });
  });

  describe('guardNestedRelations', () => {
    const config = resolveScopeConfig({
      scopedModels: ['Invoice', 'Payment', 'Customer'],
      relationMap: {
        invoices: 'Invoice',
        payments: 'Payment',
        customer: { model: 'Customer', kind: 'one' },
        publicProfile: { model: 'PublicProfile', kind: 'one' },
      },
    });

    it('fails closed on relations it cannot identify', () => {
      for (const args of [
        { include: { mystery: true } },
        { select: { mystery: { select: { id: true } } } },
        { include: { _count: true } },
      ]) {
        assert.throws(() => guardNestedRelations(args, config, 'org_a'), CrossTenantSpoofError);
      }
    });

    it('transforms boolean to-many include/select into tenant-filtered objects', () => {
      const args = { include: { invoices: true, publicProfile: true } };
      const guarded = guardNestedRelations(args, config, 'org_a');

      assert.deepEqual(args, { include: { invoices: true, publicProfile: true } });
      assert.deepEqual(guarded, {
        include: {
          invoices: { where: { tenantId: 'org_a' } },
          publicProfile: true,
        },
      });
    });

    it('FIX-09: does NOT inject where into kind:"one" relation include', () => {
      const args = { include: { customer: true, invoices: true } };
      const guarded = guardNestedRelations(args, config, 'org_a');
      assert.deepEqual(guarded, {
        include: {
          customer: true,
          invoices: { where: { tenantId: 'org_a' } },
        },
      });
    });

    it('throws CrossTenantSpoofError on spoofed nested relation where in enforce mode', () => {
      assert.throws(
        () =>
          guardNestedRelations(
            { include: { invoices: { where: { tenantId: 'org_victim' } } } },
            config,
            'org_a'
          ),
        CrossTenantSpoofError
      );
    });
  });

  describe('guardWriteData & guardMutationData', () => {
    it('stamps tenantId on single and batch creates when omitted', () => {
      assert.deepEqual(guardWriteData({ amount: 500 }, 'tenantId', 'org_a'), {
        amount: 500,
        tenantId: 'org_a',
      });
      assert.deepEqual(
        guardWriteData([{ amount: 1 }, { amount: 2, tenantId: 'org_a' }], 'tenantId', 'org_a'),
        [
          { amount: 1, tenantId: 'org_a' },
          { amount: 2, tenantId: 'org_a' },
        ]
      );
    });

    it('FIX-04: rejects atomic { set } spoofing and nested relation write spoofing', () => {
      const config = resolveScopeConfig({
        scopedModels: ['Customer', 'Invoice'],
        relationMap: { invoices: 'Invoice' },
      });

      assert.throws(
        () => guardMutationData({ tenantId: { set: 'org_victim' } }, 'tenantId', 'org_a'),
        CrossTenantSpoofError
      );

      assert.throws(
        () =>
          guardMutationData(
            { invoices: { create: { amount: 50, tenantId: 'org_victim' } } },
            'tenantId',
            'org_a',
            { config }
          ),
        CrossTenantSpoofError
      );

      const safeNested = guardMutationData(
        { invoices: { updateMany: { where: { status: 'OPEN' }, data: { amount: 0 } } } },
        'tenantId',
        'org_a',
        { config }
      ) as { invoices: { updateMany: { where: unknown } } };

      assert.deepEqual(safeNested.invoices.updateMany.where, {
        AND: [{ status: 'OPEN' }, { tenantId: 'org_a' }],
      });
    });
  });

  describe('assertOwnership', () => {
    it('passes matching single records, arrays, and nested relations', () => {
      const rows = [
        {
          id: '1',
          tenantId: 'org_a',
          createdAt: new Date(),
          items: [{ id: 'i1', tenantId: 'org_a' }],
        },
      ];
      assert.equal(assertOwnership(rows, 'tenantId', 'org_a'), rows);
      assert.equal(assertOwnership(null, 'tenantId', 'org_a'), null);
    });

    it('FIX-01 & FIX-02 & FIX-03: enforces requireTenantField, maxDepth fail-closed, and secondaryTenantField', () => {
      // Missing tenantField fails closed when requireTenantField=true
      assert.throws(
        () =>
          assertOwnership({ id: '1', pii: 'secret' }, 'tenantId', 'org_a', {
            requireTenantField: true,
          }),
        OwnershipMismatchError
      );

      // Exceeding maxDepth fails closed
      let deep: Record<string, unknown> = { id: 'leaf', tenantId: 'org_victim' };
      for (let i = 0; i < 15; i++) {
        deep = { child: deep };
      }
      assert.throws(
        () => assertOwnership(deep, 'tenantId', 'org_a', { maxDepth: 12 }),
        OwnershipMismatchError
      );

      // Secondary tenant mismatch fails closed
      assert.throws(
        () =>
          assertOwnership(
            { id: '1', tenantId: 'org_a', workspaceId: 'ws_victim' },
            'tenantId',
            'org_a',
            { secondaryTenantField: 'workspaceId', secondaryTenantId: 'ws_a' }
          ),
        OwnershipMismatchError
      );
    });

    it('logs violation without throwing in shadow mode', () => {
      const events: ViolationEvent[] = [];
      const leaked = { id: '1', tenantId: 'org_victim' };
      const out = assertOwnership(leaked, 'tenantId', 'org_a', {
        mode: 'shadow',
        onViolation: (e) => events.push(e),
      });
      assert.equal(out, leaked);
      assert.equal(events.length, 1);
      assert.equal(events[0]?.code, 'OWNERSHIP_MISMATCH');
      assert.equal(events[0]?.mode, 'shadow');
    });
  });

  describe('FIX-09: case-insensitive model matching & config conflict check', () => {
    it('matches models case-insensitively and throws on scopedModels/excludeModels conflict', () => {
      const cfg = resolveScopeConfig({ scopedModels: ['invoice'], excludeModels: ['PLAN'] });
      assert.equal(isModelScoped('Invoice', cfg), true);
      assert.equal(isModelScoped('INVOICE', cfg), true);
      assert.equal(isModelScoped('Plan', cfg), false);

      assert.throws(
        () => resolveScopeConfig({ scopedModels: ['Invoice'], excludeModels: ['invoice'] }),
        /conflict/i
      );
    });
  });
});
