# Security Policy

## Supported Versions

Security fixes are maintained for the following release lines:

| Version | Supported |
| ------- | --------- |
| `0.2.x` | Yes       |
| `< 0.2` | No, upgrade: 0.1.0 has known cross-tenant bypasses |

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through either channel:

1. **GitHub Security Advisories (preferred):** [https://github.com/brighteyekid/scopemw/security/advisories/new](https://github.com/brighteyekid/scopemw/security/advisories/new)
2. **Maintainer contact:** Open a private security report via the maintainer profile at [https://github.com/brighteyekid](https://github.com/brighteyekid).

Include:
- Affected `scopemw` version, Node.js version, and ORM/framework adapter (`prisma`, `drizzle`, `express`, `fastify`, `hono`, `next`).
- Minimal reproduction snippet or query payload demonstrating the cross-tenant bypass.
- Expected vs. actual isolation behavior.

We aim to acknowledge reports within 48 hours and provide a fix or mitigation plan within 7 days for confirmed critical/high findings.

## Threat Model & Scope

### In Scope
- Cross-tenant data reads, updates, deletes, or inserts bypassing `enforce` mode in `scopePrisma` or `createScopedDrizzle`.
- `AsyncLocalStorage` context leakage or cross-request tenant drift across concurrent async workloads or HTTP adapters.
- Bypassing `unsafeBypass()` audit hooks or leaking internal RLS bypass primitives on public package exports.
- Nested write (`create`, `createMany`, `connect`, `connectOrCreate`, `set`, `disconnect`, `update`, `upsert`, `delete`), nested `include`/`select`, or relation filter (`is`, `isNot`, `some`, `every`, `none`) cross-tenant leaks.
- Prototype pollution, getter/proxy or AST-depth bypasses in query inspection.

### Security Scope & Trust Boundaries
- **External graph/ReBAC engines:** `scopemw` provides `actorField`/`actorScopedModels`/`actorBypassRoles`, in-process `createPolicyEvaluator()` (`rolePermissions`, `roleInherits`, `modelRoles`), and sync/async `authorize()` (`PolicyDeniedError`) to integrate OPA, SpiceDB, or OpenFGA without bundling an external engine.
- **Raw foreign-key scalars:** Declared FKs in `foreignKeyMap` enforce batched `mode: 'verify'` (including `actorField` on Prisma) or zero-query `mode: 'reject'`; `strictForeignKeys: true` (with `allowedScalarIdFields`) closes undeclared `*Id`/`*_id` scalars. Without either, a raw foreign key to another tenant's row is accepted (reads through it are still blocked). Pair with composite FKs or PostgreSQL RLS (`withPrismaRls` / `withDrizzleRls`).
- **Raw SQL fragments:** the Drizzle check on `sql` text catches mistakes. Passing user input to `sql.raw()` is SQL injection and out of scope.
- **RLS roles:** superusers and `BYPASSRLS` roles ignore policies, so RLS needs a dedicated application role.
- **`shadow` mode:** Intentionally observe-only for Day-1 telemetry; enforce destructive ops immediately via `enforceOperations` and critical tables via `modelModes`.
- **Governed `unsafeBypass()`:** Explicit opt-out blocks audit via SIEM hooks and can be disabled (`allowBypass: false`) or restricted (`allowedBypassActors`) per client.
