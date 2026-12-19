# 04 — RBAC, Actor Isolation & Foreign-Key Protection

[Back to Master Index](../../DOCUMENT.md)

## 1. Intra-Tenant Actor Isolation (`actorField`)

Isolates private user-owned rows inside the same tenant (User A vs. User B in `org_acme`) while allowing privileged roles to bypass actor scoping:

```ts
const db = scopePrisma(prisma, {
  actorField: 'userId',
  actorScopedModels: ['PrivateNote', 'Draft'],
  actorBypassRoles: ['admin', 'support'],
});
```

- When a model matches `actorScopedModels` (or all scoped models if `actorScopedModels` is omitted) and the caller does not hold a role in `actorBypassRoles`:
  - `ctx.actorId` is required (throws `MissingScopeContextError` if omitted).
  - Reads, updates, deletes, and nested writes automatically inject and spoof-check `actorField: ctx.actorId`.
  - Prisma `foreignKeyMap` `mode: 'verify'` ownership queries also include `[actorField]: ctx.actorId` when the target parent model is actor-scoped.

## 2. In-Process RBAC & Policy Gate (`createPolicyEvaluator` + `authorize`)

`createPolicyEvaluator()` compiles role permissions, cycle-safe transitive role inheritance, and per-model role allowlists into a synchronous zero-allocation predicate compatible with both Prisma and Drizzle:

```ts
import { createPolicyEvaluator, scopePrisma } from 'scopemw';

const authorize = createPolicyEvaluator({
  rolePermissions: {
    viewer: ['findMany', 'findFirst', 'select'],
    editor: ['create', 'update'],
    admin: ['*'],
  },
  roleInherits: {
    admin: ['editor'],
    editor: ['viewer'], // transitive: admin -> editor -> viewer (cycles terminate safely)
  },
  modelRoles: {
    Billing: ['admin', 'finance'],
  },
});

export const db = scopePrisma(prisma, { authorize });
```

- **Fail-closed:** Missing or empty `ctx.roles` returns `false` and throws `PolicyDeniedError` (`code: 'POLICY_DENIED'`, `httpStatus: 403`).
- **External Policy Engines:** Prisma also supports `async authorize({ ctx, model, operation, args })` for plugging in OPA, SpiceDB, or OpenFGA.

## 3. Raw Foreign-Key Scalar Protection (`foreignKeyMap` & `strictForeignKeys`)

Prevents cross-tenant attachment attacks such as `Comment.create({ data: { invoiceId: 'inv_VICTIM' } })`:

```ts
const db = scopePrisma(prisma, {
  foreignKeyMap: {
    invoiceId: { model: 'Invoice', mode: 'verify' },       // 1 batched ownership query
    legacyOrgId: { model: 'LegacyOrg', mode: 'reject' },   // 0-query hard block
    refCode: { model: 'CodeLookup', targetField: 'code', mode: 'verify' },
  },
  strictForeignKeys: true,                                 // closed-world guard for undeclared *Id / *_id
  allowedScalarIdFields: ['stripePriceId', 'correlationId'],
});
```

- **Batched `mode: 'verify'` (Prisma):** Groups references per target model/field into a single ownership query. For `targetField === 'id'`, uses `delegate.count()`. For non-unique `targetField`, uses `delegate.findMany()` and counts distinct matched values in a `Set` so duplicate rows in Tenant A can never mask a foreign ID from Tenant B. Includes case-insensitive delegate resolution.
- **Zero-query `mode: 'reject'` (Prisma & Drizzle):** Rejects raw scalar FK writes immediately with `CrossTenantSpoofError` before any DB query.
- **Closed-world `strictForeignKeys: true`:** Scans write payloads (including nested `create`, `createMany.data`, `connectOrCreate.create`, `update`, `updateMany.data`, `upsert`, and `{ set }` wrappers) for any undeclared scalar ending in `Id` or `_id` (excluding `id`, `tenantField`, `secondaryTenantField`, `actorField`, `foreignKeyMap`, `allowedScalarIdFields`, and `null`/`undefined`). Throws `CrossTenantSpoofError` with 0 DB queries.
