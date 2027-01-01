---
title: Roll out and bypass
description: Add scopemw to a live app in steps, and run admin work across tenants.
---

## 1. Watch

Shadow mode does not change queries. It reports what would have been refused.

```ts
const db = scopePrisma(prisma, {
  scopedModels: ['Invoice', 'Payment', 'Customer'],
  mode: 'shadow',
  onViolation: (event) => logger.warn(event),
});
```

It reports forged tenants, raw SQL, missing tenants and foreign rows that came back. It can only recognize a foreign row if the query returned its tenant column.

## 2. Enforce the riskiest parts

```ts
mode: 'shadow',
enforceOperations: ['delete', 'deleteMany', 'updateMany'],
modelModes: { Payment: 'enforce' },
```

## 3. Enforce everything

Remove `mode` once the reports stop. `enforce` is the default.

## Bypass

Some work has to cross tenants, such as a nightly report. Give a reason and say who is doing it:

```ts
import { registerGlobalBypassAuditor, unsafeBypass } from 'scopemw';

registerGlobalBypassAuditor((entry) => auditLog.write(entry));

await unsafeBypass({ reason: 'nightly billing report', actor: 'cron:billing' }, () =>
  db.invoice.groupBy({ by: ['tenantId'], _sum: { amount: true } })
);
```

A missing actor, or a reason shorter than five characters, throws. Limit who may do this for each client:

| Option                                  | Effect                                                   |
| --------------------------------------- | -------------------------------------------------------- |
| `allowBypass: false`                    | This client never leaves its tenant. Use it for your API |
| `allowedBypassActors: ['cron:billing']` | Only these actors may bypass                             |

## Switch tenant

To act for one other tenant, for example in a support tool:

```ts
import { unsafeSwitchTenant } from 'scopemw';

await unsafeSwitchTenant({ reason: 'support ticket 4211', actor: 'usr_7' }, 'org_globex', () =>
  db.invoice.findMany()
);
```

Queries stay scoped, now to the other tenant, and the switch is audited in the same way.

## Cached data

A cache is outside the guard. Check what comes back:

```ts
import { assertOwnership, requireTenantId } from 'scopemw';

const invoice = assertOwnership(await cache.get(key), 'tenantId', requireTenantId());
```
