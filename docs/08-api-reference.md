---
title: API reference
description: Every import path, option and error.
---

## Imports

| Path              | Exports                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `scopemw`         | Everything                                                                                  |
| `scopemw/prisma`  | `scopePrisma`, `createPrismaScopeExtension`, `withPrismaRls` and the scope functions        |
| `scopemw/drizzle` | `createScopedDrizzle`, `createScopedDrizzleAsync`, `withDrizzleRls` and the scope functions |
| `scopemw/http`    | All HTTP adapters and the scope functions                                                   |
| `scopemw/express` | `expressScopeMiddleware`                                                                    |
| `scopemw/fastify` | `fastifyScopeHook`                                                                          |
| `scopemw/hono`    | `honoScopeMiddleware`                                                                       |
| `scopemw/next`    | `withTenantAction`                                                                          |

The scope functions are `withTenant`, `withScope`, `unsafeBypass`, `unsafeSwitchTenant`, `getScopeContext` and `requireTenantId`. Every path works with `import` and `require`, and both share the same scope.

Prefer `scopePrisma(client, config)` to `createPrismaScopeExtension(config)`. Without the client, scopemw cannot read relations or look up rows, and refuses what it cannot check.

## Options

Both `scopePrisma` and `createScopedDrizzle` take these.

### What is scoped

| Option                 | Default      | Description                                                                                    |
| ---------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `tenantField`          | `'tenantId'` | The tenant column                                                                              |
| `secondaryTenantField` | none         | A second level, such as `workspaceId`                                                          |
| `scopedModels`         | all models   | Models to scope. A Drizzle table that has the tenant column is scoped even if it is not listed |
| `excludeModels`        | none         | Models shared by all tenants                                                                   |
| `actorField`           | none         | The owner column for [private rows](./06-access-control.md#private-rows)                       |
| `actorScopedModels`    | all scoped   | Models `actorField` applies to                                                                 |
| `actorBypassRoles`     | none         | Roles that see every user's rows                                                               |

### What is checked

| Option                  | Default       | Description                                                                                       |
| ----------------------- | ------------- | ------------------------------------------------------------------------------------------------- |
| `authorize`             | none          | Decides whether an operation is allowed. See [Roles](./06-access-control.md#roles)                |
| `foreignKeyMap`         | `{}`          | Rules for [ID columns without a relation](./06-access-control.md#foreign-keys-without-a-relation) |
| `strictForeignKeys`     | `false`       | Refuse ID columns that are not checked                                                            |
| `allowedScalarIdFields` | none          | ID columns that `strictForeignKeys` accepts                                                       |
| `uniqueStrategy`        | `'downgrade'` | Prisma only. [How `findUnique` is checked](./02-prisma.md#choosing-how-findunique-is-checked)     |
| `relationMap`           | from Prisma   | Relations to add when they cannot be read from the client                                         |
| `tenantRelation`        | from Prisma   | The relation behind `tenantField`, or `false` if there is none                                    |
| `blockRawQueries`       | `true`        | Refuse raw SQL outside `unsafeBypass()`                                                           |
| `maxDepth`              | `12`          | Deeper queries are refused                                                                        |

### How it responds

| Option                | Default     | Description                                      |
| --------------------- | ----------- | ------------------------------------------------ |
| `mode`                | `'enforce'` | `'shadow'` only reports                          |
| `modelModes`          | `{}`        | Mode for individual models                       |
| `enforceOperations`   | none        | Operations that are enforced even in shadow mode |
| `allowBypass`         | `true`      | Whether `unsafeBypass()` works on this client    |
| `allowedBypassActors` | anyone      | Actors that may use `unsafeBypass()`             |
| `onViolation`         | none        | Called for each violation                        |
| `onBypass`            | none        | Called for each bypass                           |

## Errors

Each error has a `code` and an `httpStatus`.

| Error                      | Code                   | Status | Cause                                                                    |
| -------------------------- | ---------------------- | ------ | ------------------------------------------------------------------------ |
| `MissingScopeContextError` | `MISSING_CONTEXT`      | 500    | No tenant or user is set, or the value is not valid                      |
| `CrossTenantSpoofError`    | `CROSS_TENANT_SPOOF`   | 403    | A filter or write names another tenant or its rows, or cannot be checked |
| `OwnershipMismatchError`   | `OWNERSHIP_MISMATCH`   | 403    | A returned row belongs to another tenant                                 |
| `RawQueryBlockedError`     | `RAW_QUERY_BLOCKED`    | 403    | Raw SQL or an unknown operation                                          |
| `PolicyDeniedError`        | `POLICY_DENIED`        | 403    | `authorize` said no                                                      |
| `ScopeReentryError`        | `SCOPE_REENTRY`        | 500    | A nested scope tried to change the tenant                                |
| `BypassAuditError`         | `BYPASS_AUDIT_INVALID` | 500    | The bypass has no valid reason or actor, or is not allowed               |
