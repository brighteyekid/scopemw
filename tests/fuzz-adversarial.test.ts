import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CrossTenantSpoofError } from '../src/errors.js';
import {
  guardNestedRelations,
  inspectWhereForSpoofing,
  isPlainObject,
  resolveScopeConfig,
  withTenant,
  wrapWhereStrict,
} from '../src/index.js';

/** Deterministic xorshift32 PRNG for reproducible fuzzing */
function createRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0x100000000;
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick<T>(arr: readonly T[]): T {
      return arr[this.int(0, arr.length - 1)]!;
    },
  };
}

const SPOOF_PAYLOADS: readonly unknown[] = [
  'org_victim',
  { equals: 'org_victim' },
  { in: ['org_attacker', 'org_victim'] },
  { not: 'org_attacker' },
  { notIn: ['org_attacker'] },
  { gt: 'org_a' },
  { lt: 'org_z' },
  { startsWith: 'org_' },
  { contains: 'victim' },
  null,
  12345,
  true,
];

function buildRandomWhereTree(
  rng: ReturnType<typeof createRng>,
  depth: number,
  targetDepth: number,
  injectSpoof: boolean
): Record<string, unknown> {
  if (depth >= targetDepth) {
    if (injectSpoof) {
      return { tenantId: rng.pick(SPOOF_PAYLOADS), status: 'OPEN' };
    }
    return { status: rng.pick(['OPEN', 'PAID', 'DRAFT']), amount: rng.int(1, 5000) };
  }

  const branchType = rng.pick(['AND', 'OR', 'NOT', 'relation'] as const);
  const child = buildRandomWhereTree(rng, depth + 1, targetDepth, injectSpoof);

  if (branchType === 'AND' || branchType === 'OR') {
    const decoy = { amount: { gte: rng.int(0, 100) } };
    return { [branchType]: rng.next() > 0.5 ? [decoy, child] : [child, decoy] };
  }
  if (branchType === 'NOT') {
    // Inside NOT, even matching tenantId or any spoof must be flagged
    return { NOT: child };
  }
  const relName = rng.pick(['customer', 'invoices', 'parent', 'audit'] as const);
  return { [relName]: { is: child } };
}

describe('Adversarial Fuzzing & Memory-Safety Suite', () => {
  it('Deterministic 500-case seeded AST fuzzer: 100% spoof detection rate (0 false negatives)', () => {
    const rng = createRng(0x5c09e123);
    const MAX_DEPTH = 12;
    let totalCases = 0;
    let detected = 0;

    for (let i = 0; i < 500; i++) {
      const targetDepth = rng.int(1, 16);
      const tree = buildRandomWhereTree(rng, 1, targetDepth, true);
      const res = inspectWhereForSpoofing(tree, 'tenantId', 'org_attacker', MAX_DEPTH);
      totalCases++;
      if (res.spoofed) {
        detected++;
      } else {
        assert.fail(
          `False negative on fuzz case #${i} (depth=${targetDepth}): ${JSON.stringify(tree)}`
        );
      }
    }

    assert.equal(totalCases, 500);
    assert.equal(detected, 500);
  });

  it('0 uncaught exceptions on malformed/exotic JS values, null-prototype objects, circulars, and proto keys', () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.tenantId = 'org_victim';

    const circular: Record<string, unknown> = { status: 'OPEN' };
    circular.self = circular;

    const protoPolluted = JSON.parse(
      '{"__proto__":{"tenantId":"org_victim"},"constructor":{"prototype":{"tenantId":"org_victim"}}}'
    );

    const exoticInputs: unknown[] = [
      new Date(),
      /org_victim/g,
      new Map([['tenantId', 'org_victim']]),
      new Set(['org_victim']),
      BigInt(42),
      Symbol('tenant'),
      () => 'org_victim',
      null,
      undefined,
      '',
      0,
      NaN,
      nullProto,
      circular,
      protoPolluted,
      { a: new Date(), b: /regex/, c: new Map(), d: new Set(), e: BigInt(99), f: Symbol('x') },
    ];

    for (const input of exoticInputs) {
      assert.doesNotThrow(() => inspectWhereForSpoofing(input, 'tenantId', 'org_attacker', 12));
      const isFilter = input === null || input === undefined || isPlainObject(input);
      if (isFilter) {
        assert.doesNotThrow(() => wrapWhereStrict(input, 'tenantId', 'org_attacker'));
      } else {
        // Silently dropping the filter would widen the query to everything the tenant owns.
        assert.throws(
          () => wrapWhereStrict(input, 'tenantId', 'org_attacker'),
          CrossTenantSpoofError
        );
      }
    }

    // Null-prototype spoof MUST still be detected
    assert.equal(inspectWhereForSpoofing(nullProto, 'tenantId', 'org_attacker').spoofed, true);
  });

  it('Whitespace, null-byte, empty string, and type-confusion edge cases fail closed', () => {
    const edgeCases: unknown[] = [
      ' org_attacker ',
      'org_attacker ',
      ' org_victim ',
      'org_attacker\0',
      '',
      '   ',
      123,
      '123',
      false,
    ];

    for (const bad of edgeCases) {
      const res = inspectWhereForSpoofing({ tenantId: bad }, 'tenantId', 'org_attacker');
      assert.equal(res.spoofed, true, `Expected spoofed=true for tenantId=${JSON.stringify(bad)}`);
    }

    // Numeric 123 vs string '123' type confusion
    assert.equal(inspectWhereForSpoofing({ tenantId: 123 }, 'tenantId', '123').spoofed, true);
  });

  it('Heap / memory retention gate: 50,000 sequential scope + guard cycles show bounded memory growth', () => {
    const config = resolveScopeConfig({
      scopedModels: ['Invoice', 'Customer'],
      relationMap: { invoices: 'Invoice', customer: { model: 'Customer', kind: 'one' } },
    });

    // Warmup 2,000 cycles to stabilize V8 JIT & inline caches
    for (let i = 0; i < 2_000; i++) {
      withTenant('org_warmup', () => {
        const w = { OR: [{ status: 'OPEN' }, { id: `inv_${i}` }] };
        inspectWhereForSpoofing(w, 'tenantId', 'org_warmup', 12);
        wrapWhereStrict(w, 'tenantId', 'org_warmup');
        guardNestedRelations({ include: { invoices: true } }, config, 'org_warmup');
      });
    }

    const beforeHeap = process.memoryUsage().heapUsed;

    for (let i = 0; i < 50_000; i++) {
      const tid = `org_${i % 64}`;
      withTenant(tid, () => {
        const w = { OR: [{ isPublic: true }, { id: `inv_${i}` }] };
        const check = inspectWhereForSpoofing(w, 'tenantId', tid, 12);
        assert.equal(check.spoofed, false);
        wrapWhereStrict(w, 'tenantId', tid);
        guardNestedRelations({ include: { invoices: true, customer: true } }, config, tid);
      });
    }

    const afterHeap = process.memoryUsage().heapUsed;
    const growthMb = (afterHeap - beforeHeap) / (1024 * 1024);

    // Bounded growth (< 64 MB without forced GC confirms zero ALS/WeakSet retention leak)
    assert.ok(
      growthMb < 64,
      `Heap grew by ${growthMb.toFixed(2)} MB over 50,000 cycles (exceeded 64 MB safety ceiling)`
    );
  });
});
