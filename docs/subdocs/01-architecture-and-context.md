# 01 — Architecture & Async Context

[Back to Master Index](../../DOCUMENT.md)

## Execution Model

`scopemw` relies on Node.js `AsyncLocalStorage` (`node:async_hooks`) to propagate an immutable `TenantContext` across every synchronous call, `async/await` continuation, Promise chain, and timer inside a request or background job.

Because `scopemw` ships a single canonical CommonJS runtime bundle (`dist/cjs/index.js`) with a thin ESM named-export wrapper (`dist/esm/index.js`), mixed ESM and CJS imports inside the same Node.js process always share the exact same `AsyncLocalStorage` instance (eliminating the dual-package context-loss hazard).

## Context Primitives

```ts
import { withTenant, withScope, unsafeSwitchTenant, getScopeContext, requireTenantId } from 'scopemw';

// 1. Minimal tenant binding
const invoices = await withTenant('org_acme', () => db.invoice.findMany());

// 2. Full scope binding (multi-workspace + actor + RBAC roles)
const notes = await withScope(
  {
    tenantId: 'org_acme',
    secondaryTenantId: 'ws_prod',
    actorId: 'usr_42',
    roles: ['editor'],
    requestId: 'req_9f2a',
  },
  () => db.privateNote.findMany()
);

// 3. Audited switch to another tenant from inside a scope
await unsafeSwitchTenant({ reason: 'support impersonation', actor: 'usr_7' }, 'org_globex', () =>
  db.invoice.findMany()
);
```

## Fail-Closed Input Validation

`buildFrozenContext()` validates every field before entering `AsyncLocalStorage` and throws `MissingScopeContextError` on invalid input:

- `tenantId`: must be a non-empty string after `.trim()` and must not contain control characters.
- `secondaryTenantId`, `actorId`, `requestId`: when provided (not `undefined`), must be non-empty trimmed strings (rejects numbers, objects, or whitespace-only strings).
- `roles`: when provided, must be an array of non-empty strings; frozen via `Object.freeze([...])`.
- The resulting `TenantContext` is frozen via `Object.freeze()` so downstream code cannot mutate `ctx.tenantId` or `ctx.roles` mid-request.

## Nested Scopes & Concurrency

- **Re-entry lock:** calling `withTenant('org_b', ...)` inside `withTenant('org_a', ...)` throws `ScopeReentryError`. Repeating the same tenant is allowed and keeps the outer actor and roles. `unsafeSwitchTenant()` is the only way to change tenant, and it requires a reason and an actor like `unsafeBypass()`.
- **Lazy queries:** a Prisma or Drizzle query returned from `withTenant()` without `await` still runs inside that scope.
- **`enterScope()`** binds the rest of the current async execution and is meant for one-off scripts. HTTP adapters never use it.
- Every HTTP adapter wraps the request in `AsyncLocalStorage.run()`. Tests send 100 requests for 10 tenants with randomized timers and microtasks through each adapter, plus 300-way load tests and 1,000-way `Promise.all` tests, with no context bleed.
- Median `AsyncLocalStorage` lookup: `10 ns` (Node `v22.23.4`).
