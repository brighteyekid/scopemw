# 05 — HTTP Adapters, Graduated Rollout & Governance

[Back to Master Index](../../DOCUMENT.md)

## HTTP Framework Adapters

Every adapter extracts tenant identity from a trusted server-side source (`resolveTenant`) and fails closed (`401` / `MissingScopeContextError`) when absent. There is no default: scopemw never reads `x-tenant-id` or any other header by itself. Arrays (duplicate headers), empty strings, control characters and other types are rejected, and a resolver that throws or rejects stops the request.

### Express (`scopemw/express`)

```ts
import { expressScopeMiddleware } from 'scopemw/express';

app.use(
  expressScopeMiddleware({
    resolveTenant: (req) => req.auth?.orgId,
  })
);
```

Uses a synchronous fast-path when `resolveTenant` returns a non-Promise value.

### Fastify (`scopemw/fastify`)

```ts
import { fastifyScopeHook } from 'scopemw/fastify';

fastify.addHook('onRequest', fastifyScopeHook({ resolveTenant: (req) => req.user?.orgId }));
```

Runs the rest of the request lifecycle inside `AsyncLocalStorage.run()`. Works from `onRequest`, `preParsing`, `preValidation` and `preHandler`.

### Hono (`scopemw/hono`)

```ts
import { honoScopeMiddleware } from 'scopemw/hono';

app.use('*', honoScopeMiddleware({ resolveTenant: (c) => c.get('session')?.orgId }));
```

### Next.js Server Actions (`scopemw/next`)

```ts
import { withTenantAction } from 'scopemw/next';

export const listInvoices = withTenantAction(
  async () => (await getServerSession())?.orgId,
  async () => db.invoice.findMany()
);
```

## 3-Day Zero-Breakage Rollout

1. **Day 1 — Shadow Telemetry:** Deploy `mode: 'shadow'` with `onViolation(ev)`. Queries are not changed. You get a `ViolationEvent` with a stack trace for spoofs, raw SQL and missing context, and for foreign rows that came back with their tenant column.
2. **Day 2 — Destructive-Op Lock & Per-Model Graduation:** Keep reads in `shadow` while immediately enforcing destructive writes via `enforceOperations` and critical tables via `modelModes`:

```ts
export const db = scopePrisma(prisma, {
  scopedModels: ['Invoice', 'Payment', 'Customer', 'AuditLog'],
  mode: 'shadow',
  enforceOperations: ['delete', 'deleteMany', 'updateMany'],
  modelModes: { Invoice: 'enforce', Payment: 'enforce' },
  allowedBypassActors: ['cron:billing'],
  onViolation: (ev) => siem.warn(ev),
});
```

3. **Day 3 — Full Enforcement:** Flip global `mode: 'enforce'` once shadow telemetry reaches zero unexpected violations.

## Governed `unsafeBypass()` & Cache Verification

```ts
import { registerGlobalBypassAuditor, unsafeBypass, assertOwnership } from 'scopemw';

registerGlobalBypassAuditor((meta) => auditLog.write({ event: 'SCOPE_BYPASS', ...meta }));

await unsafeBypass(
  { reason: 'nightly billing reconciliation', actor: 'cron:billing' },
  () => workerDb.$queryRawUnsafe('SELECT tenant_id, SUM(amount) FROM invoices GROUP BY tenant_id')
);

// Post-query / Redis cache verification
const cached = assertOwnership(await redis.get(key), 'tenantId', tenantId);
```

- `reason` (`< 5` chars) or empty `actor` throws `BypassAuditError`.
- Public API clients should set `allowBypass: false` so `unsafeBypass()` can never disable isolation on internet-facing handlers (`withPrismaRls` / `withDrizzleRls` continue working).
- Worker/admin clients can set `allowedBypassActors: ['cron:billing']` to allowlist specific service principals.
