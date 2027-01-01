import {
  getScopeContext,
  requireTenantId,
  unsafeBypass,
  unsafeSwitchTenant,
  withScope,
  withTenant,
} from '../context.js';
import { MissingScopeContextError } from '../errors.js';
import type { TenantContext } from '../types.js';

export { getScopeContext, requireTenantId, unsafeBypass, unsafeSwitchTenant, withScope, withTenant };

export type ResolvedTenantInput =
  | string
  | Omit<TenantContext, 'bypass'>
  | null
  | undefined;

export type TenantResolver<TReq = unknown> = (
  req: TReq
) => ResolvedTenantInput | Promise<ResolvedTenantInput>;

function runWithResolved<T>(resolved: string | Omit<TenantContext, 'bypass'>, fn: () => T): T {
  if (typeof resolved === 'string') {
    return withTenant(resolved, fn);
  }
  return withScope(resolved, fn);
}

function isValidResolved(
  value: ResolvedTenantInput
): value is string | Omit<TenantContext, 'bypass'> {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (value && typeof value === 'object' && typeof value.tenantId === 'string') {
    return value.tenantId.trim().length > 0;
  }
  return false;
}

function isThenable(val: unknown): val is PromiseLike<ResolvedTenantInput> {
  return (
    val !== null &&
    (typeof val === 'object' || typeof val === 'function') &&
    typeof (val as { then?: unknown }).then === 'function'
  );
}

// ---------------------------------------------------------------------------
// Express / Connect Middleware
// ---------------------------------------------------------------------------

export interface ExpressResponseLike {
  status?: (code: number) => ExpressResponseLike;
  json?: (body: unknown) => unknown;
  statusCode?: number;
  end?: (chunk?: string) => unknown;
}

export interface ExpressScopeOptions<
  TReq = unknown,
  TRes extends ExpressResponseLike = ExpressResponseLike,
> {
  readonly resolveTenant: TenantResolver<TReq>;
  readonly onMissing?: (req: TReq, res: TRes, next: (err?: unknown) => void) => void;
}

export function expressScopeMiddleware<
  TReq = unknown,
  TRes extends ExpressResponseLike = ExpressResponseLike,
>(options: ExpressScopeOptions<TReq, TRes>) {
  return (req: TReq, res: TRes, next: (err?: unknown) => void): void => {
    const finish = (resolved: ResolvedTenantInput): void => {
      if (!isValidResolved(resolved)) {
        if (options.onMissing) {
          options.onMissing(req, res, next);
          return;
        }
        if (typeof res.status === 'function' && typeof res.json === 'function') {
          res.status(401).json?.({
            error: 'MISSING_CONTEXT',
            message: 'Tenant context could not be resolved for this request.',
          });
          return;
        }
        res.statusCode = 401;
        res.end?.('Unauthorized: missing tenant context');
        return;
      }
      runWithResolved(resolved, () => next());
    };

    let result: ResolvedTenantInput | Promise<ResolvedTenantInput>;
    try {
      result = options.resolveTenant(req);
    } catch (err) {
      next(err);
      return;
    }

    // Synchronous fast path: zero microtask overhead when resolveTenant is sync
    if (isThenable(result)) {
      // The second then() also catches what finish() throws; otherwise the request would hang.
      result.then(finish).then(undefined, next);
    } else {
      finish(result);
    }
  };
}

// ---------------------------------------------------------------------------
// Fastify Hook (`onRequest` / `preHandler`)
// ---------------------------------------------------------------------------

export interface FastifyReplyLike {
  code?: (statusCode: number) => FastifyReplyLike;
  status?: (statusCode: number) => FastifyReplyLike;
  send?: (payload: unknown) => unknown;
}

export interface FastifyScopeOptions<
  TReq = unknown,
  TReply extends FastifyReplyLike = FastifyReplyLike,
> {
  readonly resolveTenant: TenantResolver<TReq>;
  readonly onMissing?: (req: TReq, reply: TReply, done: (err?: Error) => void) => void;
}

/**
 * Callback-style Fastify hook for any stage from `onRequest` to `preHandler`. Everything after it
 * runs inside `AsyncLocalStorage.run()`, so the scope ends with the request.
 */
export function fastifyScopeHook<
  TReq = unknown,
  TReply extends FastifyReplyLike = FastifyReplyLike,
>(options: FastifyScopeOptions<TReq, TReply>) {
  return (req: TReq, reply: TReply, done: (err?: Error) => void): void => {
    const finish = (resolved: ResolvedTenantInput): void => {
      if (!isValidResolved(resolved)) {
        if (options.onMissing) {
          options.onMissing(req, reply, done);
          return;
        }
        const setter = reply.code ?? reply.status;
        if (typeof setter === 'function' && typeof reply.send === 'function') {
          setter.call(reply, 401).send?.({
            error: 'MISSING_CONTEXT',
            message: 'Tenant context could not be resolved for this request.',
          });
          return;
        }
        done(new MissingScopeContextError('Tenant context could not be resolved.'));
        return;
      }
      runWithResolved(resolved, () => done());
    };
    const fail = (err: unknown): void => done(err instanceof Error ? err : new Error(String(err)));

    let result: ResolvedTenantInput | Promise<ResolvedTenantInput>;
    try {
      result = options.resolveTenant(req);
    } catch (err) {
      fail(err);
      return;
    }

    if (isThenable(result)) {
      result.then(finish).then(undefined, fail);
      return;
    }
    // Fastify does not catch synchronous throws from callback hooks; they would end the process.
    try {
      finish(result);
    } catch (err) {
      fail(err);
    }
  };
}

// ---------------------------------------------------------------------------
// Hono Middleware
// ---------------------------------------------------------------------------

export interface HonoContextLike {
  json?: (object: unknown, status?: number) => unknown;
  text?: (text: string, status?: number) => unknown;
}

export interface HonoScopeOptions<TCtx extends HonoContextLike = HonoContextLike> {
  readonly resolveTenant: TenantResolver<TCtx>;
  readonly onMissing?: (c: TCtx) => unknown | Promise<unknown>;
}

export function honoScopeMiddleware<TCtx extends HonoContextLike = HonoContextLike>(
  options: HonoScopeOptions<TCtx>
) {
  return async (c: TCtx, next: () => Promise<void>): Promise<unknown> => {
    const resolved = await options.resolveTenant(c);
    if (!isValidResolved(resolved)) {
      if (options.onMissing) {
        return options.onMissing(c);
      }
      if (typeof c.json === 'function') {
        return c.json(
          {
            error: 'MISSING_CONTEXT',
            message: 'Tenant context could not be resolved for this request.',
          },
          401
        );
      }
      if (typeof c.text === 'function') {
        return c.text('Unauthorized: missing tenant context', 401);
      }
      throw new MissingScopeContextError('Tenant context could not be resolved.');
    }
    return runWithResolved(resolved, () => next());
  };
}

// ---------------------------------------------------------------------------
// Next.js App Router / Server Actions
// ---------------------------------------------------------------------------

/**
 * Wraps a Next.js Server Action or Route Handler so every database call inside
 * executes under an isolated `AsyncLocalStorage` tenant context.
 */
export function withTenantAction<TArgs extends unknown[], TResult>(
  resolveTenant: (...args: TArgs) => ResolvedTenantInput | Promise<ResolvedTenantInput>,
  serverActionFn: (...args: TArgs) => Promise<TResult> | TResult
): (...args: TArgs) => Promise<TResult> {
  return async (...args: TArgs): Promise<TResult> => {
    const resolved = await resolveTenant(...args);
    if (!isValidResolved(resolved)) {
      throw new MissingScopeContextError(
        'Tenant context could not be resolved for Server Action.'
      );
    }
    return runWithResolved(resolved, () => serverActionFn(...args));
  };
}
