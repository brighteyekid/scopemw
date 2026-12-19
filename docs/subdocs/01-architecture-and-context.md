# 01 — Architecture & Async Context

[Back to Master Index](../../DOCUMENT.md)

## Execution Model

`scopemw` relies on Node.js `AsyncLocalStorage` (`node:async_hooks`) to propagate an immutable `TenantContext` across every synchronous call, `async/await` continuation, Promise chain, and timer inside a request or background job.

Because `scopemw` ships a single canonical CommonJS runtime bundle (`dist/cjs/index.js`) with a thin ESM named-export wrapper (`dist/esm/index.js`), mixed ESM and CJS imports inside the same Node.js process always share the exact same `AsyncLocalStorage` instance (eliminating the dual-package context-loss hazard).

## Context Primitives

```ts
import { withTenant, withScope, enterScope, getScopeContext, requireTenantId } from 'scopemw';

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

// 3. Framework-hook binding (used internally by fastifyScopeHook)
enterScope({ tenantId: 'org_acme', actorId: 'usr_42', roles: ['viewer'] });
```

## Fail-Closed Input Validation

`buildFrozenContext()` validates every field before entering `AsyncLocalStorage` and throws `MissingScopeContextError` on invalid input:

- `tenantId`: must be a non-empty string after `.trim()` and must not contain null bytes (`\0`).
- `secondaryTenantId`, `actorId`, `requestId`: when provided (not `undefined`), must be non-empty trimmed strings (rejects numbers, objects, or whitespace-only strings).
- `roles`: when provided, must be an array of non-empty strings; frozen via `Object.freeze([...])`.
- The resulting `TenantContext` is frozen via `Object.freeze()` so downstream code cannot mutate `ctx.tenantId` or `ctx.roles` mid-request.

## Nested Scopes & Concurrency

- Calling `withTenant('org_b', ...)` inside `withTenant('org_a', ...)` isolates the inner callback to `org_b` and deterministically restores `org_a` on return or throw.
- Verified with zero context bleed across 1,000-way `Promise.all` isolation tests and 300-way interleaved HTTP concurrency load tests on Express, Fastify (including 50-way randomized async `resolveTenant` delays), and Hono.
- Median `AsyncLocalStorage` lookup overhead: `5 ns` (`p95: 66 ns`, `p99: 69 ns` on Node `v18.20.4`).
