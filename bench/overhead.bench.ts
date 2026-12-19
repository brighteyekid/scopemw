import {
  createPrismaScopeExtension,
  getScopeContext,
  inspectWhereForSpoofing,
  withTenant,
  wrapWhereStrict,
} from '../src/index.js';

const WARMUP_ITERATIONS = 10_000;
const MEASURED_ITERATIONS = 100_000;
const BATCH_SIZE = 25;
const SAMPLES = MEASURED_ITERATIONS / BATCH_SIZE;
const SYNC_BUDGET_NS = 2_500;
const ASYNC_BUDGET_NS = Number(process.env.SCOPEMW_BENCH_ASYNC_BUDGET_NS ?? 4_000);

interface BenchStats {
  readonly name: string;
  readonly medianNs: number;
  readonly p95Ns: number;
  readonly p99Ns: number;
  readonly budgetNs: number;
}

function percentile(sorted: Float64Array, p: number): number {
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx]!;
}

function runSyncBench(name: string, fn: () => void, budgetNs: number): BenchStats {
  for (let i = 0; i < WARMUP_ITERATIONS; i++) {
    fn();
  }

  const samples = new Float64Array(SAMPLES);
  for (let s = 0; s < SAMPLES; s++) {
    const start = process.hrtime.bigint();
    for (let b = 0; b < BATCH_SIZE; b++) {
      fn();
    }
    const elapsed = Number(process.hrtime.bigint() - start);
    samples[s] = elapsed / BATCH_SIZE;
  }

  samples.sort();
  return {
    name,
    medianNs: Math.round(percentile(samples, 0.5)),
    p95Ns: Math.round(percentile(samples, 0.95)),
    p99Ns: Math.round(percentile(samples, 0.99)),
    budgetNs,
  };
}

async function runAsyncBench(
  name: string,
  fn: () => Promise<unknown>,
  budgetNs: number
): Promise<BenchStats> {
  for (let i = 0; i < WARMUP_ITERATIONS; i++) {
    await fn();
  }

  const samples = new Float64Array(SAMPLES);
  for (let s = 0; s < SAMPLES; s++) {
    const start = process.hrtime.bigint();
    for (let b = 0; b < BATCH_SIZE; b++) {
      await fn();
    }
    const elapsed = Number(process.hrtime.bigint() - start);
    samples[s] = elapsed / BATCH_SIZE;
  }

  samples.sort();
  return {
    name,
    medianNs: Math.round(percentile(samples, 0.5)),
    p95Ns: Math.round(percentile(samples, 0.95)),
    p99Ns: Math.round(percentile(samples, 0.99)),
    budgetNs,
  };
}

async function main(): Promise<void> {
  const complexWhere = {
    status: 'OPEN',
    currency: 'USD',
    amount: { gte: 100 },
    OR: [{ isPublic: true }, { tag: 'priority' }],
  };

  const ext = createPrismaScopeExtension({
    scopedModels: ['Invoice'],
    relationMap: { invoices: 'Invoice' },
  }) as {
    query: {
      $allModels: {
        $allOperations: (params: {
          model: string;
          operation: string;
          args: Record<string, unknown>;
          query: (args: Record<string, unknown>) => Promise<unknown>;
        }) => Promise<unknown>;
      };
    };
  };

  const hook = ext.query.$allModels.$allOperations;
  const noopQuery = (args: Record<string, unknown>) => Promise.resolve(args);

  const results: BenchStats[] = [];

  await withTenant('org_bench_tenant', async () => {
    results.push(
      runSyncBench(
        'AsyncLocalStorage lookup',
        () => {
          getScopeContext();
        },
        SYNC_BUDGET_NS
      )
    );

    results.push(
      runSyncBench(
        'spoof-inspect + wrapWhereStrict (4-key OR)',
        () => {
          inspectWhereForSpoofing(complexWhere, 'tenantId', 'org_bench_tenant');
          wrapWhereStrict(complexWhere, 'tenantId', 'org_bench_tenant');
        },
        SYNC_BUDGET_NS
      )
    );

    results.push(
      await runAsyncBench(
        'Prisma $extends hook pass-through',
        () =>
          hook({
            model: 'Invoice',
            operation: 'findMany',
            args: { where: complexWhere },
            query: noopQuery,
          }),
        ASYNC_BUDGET_NS
      )
    );
  });

  console.log(
    `\nscopemw microbenchmark (Node ${process.version} | warmup=10,000 | measured=100,000 | sync<=${SYNC_BUDGET_NS}ns | async<=${ASYNC_BUDGET_NS}ns)\n`
  );
  console.log(
    `${'Benchmark'.padEnd(46)} ${'median'.padStart(10)} ${'p95'.padStart(10)} ${'p99'.padStart(10)}  status`
  );
  console.log('-'.repeat(86));

  let failed = false;
  for (const r of results) {
    const ok = r.medianNs <= r.budgetNs;
    if (!ok) failed = true;
    console.log(
      `${r.name.padEnd(46)} ${(r.medianNs + ' ns').padStart(10)} ${(r.p95Ns + ' ns').padStart(10)} ${(r.p99Ns + ' ns').padStart(10)}  ${ok ? 'PASS' : 'FAIL'}`
    );
  }
  console.log('');

  if (failed) {
    console.error('Benchmark gate FAILED: median exceeded configured budget.');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
