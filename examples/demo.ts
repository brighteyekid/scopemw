import { CrossTenantSpoofError, scopePrisma, withTenant } from '../src/index.js';
import type { PrismaLikeClient } from '../src/types.js';

const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

interface Invoice {
  id: string;
  tenantId: string;
  customer: string;
  email: string;
  amountUsd: number;
  isPublic: boolean;
}

const INVOICES: Invoice[] = [
  {
    id: 'inv_101',
    tenantId: 'org_attacker',
    customer: 'Attacker LLC',
    email: 'ops@attacker.io',
    amountUsd: 49,
    isPublic: false,
  },
  {
    id: 'inv_901',
    tenantId: 'org_victim',
    customer: 'Victim Corp',
    email: 'cfo@victimcorp.com',
    amountUsd: 62_400,
    isPublic: true,
  },
  {
    id: 'inv_902',
    tenantId: 'org_victim',
    customer: 'Victim Corp',
    email: 'payroll@victimcorp.com',
    amountUsd: 185_000,
    isPublic: false,
  },
];

function evalWhere(row: Record<string, unknown>, where?: Record<string, unknown>): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'AND') return (v as Record<string, unknown>[]).every((sub) => evalWhere(row, sub));
    if (k === 'OR') return (v as Record<string, unknown>[]).some((sub) => evalWhere(row, sub));
    if (row[k] !== v) return false;
  }
  return true;
}

function createInMemoryPrisma() {
  function make(hook?: (p: any) => Promise<unknown>): PrismaLikeClient & {
    invoice: { findMany: (args?: Record<string, unknown>) => Promise<Invoice[]> };
  } {
    return {
      invoice: {
        findMany: async (args = {}) => {
          const exec = async (finalArgs: Record<string, unknown>) =>
            INVOICES.filter((r) =>
              evalWhere(
                r as unknown as Record<string, unknown>,
                finalArgs.where as Record<string, unknown> | undefined
              )
            );
          if (hook) {
            return (await hook({
              model: 'Invoice',
              operation: 'findMany',
              args,
              query: exec,
            })) as Invoice[];
          }
          return exec(args);
        },
      },
      $extends: (ext: Record<string, unknown>) =>
        make((ext.query as any)?.$allModels?.$allOperations),
    };
  }
  return make();
}

async function main(): Promise<void> {
  const rawPrisma = createInMemoryPrisma();
  const guardedPrisma = scopePrisma(rawPrisma, { scopedModels: ['Invoice'] });

  const orPayload = { where: { OR: [{ isPublic: true }, { id: 'inv_902' }] } };
  const spoofPayload = { where: { tenantId: 'org_victim' } };

  // Warm up V8 JIT so displayed latency reflects hot-path overhead
  for (let i = 0; i < 200; i++) {
    await withTenant('org_attacker', () => guardedPrisma.invoice.findMany(orPayload));
    try {
      await withTenant('org_attacker', () => guardedPrisma.invoice.findMany(spoofPayload));
    } catch {
      // expected
    }
  }

  console.log(`\n${BOLD}${CYAN}scopemw — Multi-Tenant BOLA / IDOR Live Attack Demo${RESET}`);
  console.log(
    `${DIM}Active session: tenantId="org_attacker" | Target: "org_victim" invoices${RESET}\n`
  );

  // Attack 1: OR-clause smuggling
  console.log(
    `${BOLD}[1] Attack: OR-Clause Smuggling${RESET}  ${DIM}findMany(${JSON.stringify(orPayload)})${RESET}`
  );

  const leakedOr = await rawPrisma.invoice.findMany(orPayload);
  console.log(
    `  ${RED}WITHOUT scopemw -> LEAKED ${leakedOr.length} victim rows:${RESET} ${leakedOr.map((r) => `${r.id} (${r.email}, $${r.amountUsd})`).join(', ')}`
  );

  const t0 = process.hrtime.bigint();
  const safeOr = await withTenant('org_attacker', () => guardedPrisma.invoice.findMany(orPayload));
  const dt0 = Number(process.hrtime.bigint() - t0);
  console.log(
    `  ${GREEN}WITH scopemw    -> ISOLATED (${safeOr.length} victim rows returned, wrapped in strict AND in ${(dt0 / 1000).toFixed(2)} us)${RESET}\n`
  );

  // Attack 2: Explicit cross-tenant spoof
  console.log(
    `${BOLD}[2] Attack: Cross-Tenant Spoof${RESET}    ${DIM}findMany(${JSON.stringify(spoofPayload)})${RESET}`
  );

  const leakedSpoof = await rawPrisma.invoice.findMany(spoofPayload);
  console.log(
    `  ${RED}WITHOUT scopemw -> LEAKED ${leakedSpoof.length} victim rows:${RESET} ${leakedSpoof.map((r) => `${r.id} (${r.email})`).join(', ')}`
  );

  const t1 = process.hrtime.bigint();
  try {
    await withTenant('org_attacker', () => guardedPrisma.invoice.findMany(spoofPayload));
  } catch (err) {
    const dt1 = Number(process.hrtime.bigint() - t1);
    if (err instanceof CrossTenantSpoofError) {
      console.log(
        `  ${GREEN}WITH scopemw    -> BLOCKED [${err.code} / HTTP ${err.httpStatus}] in ${(dt1 / 1000).toFixed(2)} us${RESET}`
      );
      console.log(`  ${YELLOW}Reason: ${err.message}${RESET}\n`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
