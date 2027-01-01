import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  MissingScopeContextError,
  expressScopeMiddleware,
  fastifyScopeHook,
  getScopeContext,
  honoScopeMiddleware,
  requireTenantId,
  withTenantAction,
} from '../src/index.js';

describe('HTTP framework adapters', () => {
  it('FIX-08: expressScopeMiddleware uses synchronous fast-path when resolveTenant is sync', () => {
    const mw = expressScopeMiddleware<{ tenant?: string }>({
      resolveTenant: (req) => req.tenant ?? null,
    });

    let ranSync = false;
    let captured = '';
    mw({ tenant: 'org_sync_1' }, {}, () => {
      ranSync = true;
      captured = requireTenantId();
    });

    assert.equal(ranSync, true, 'Expected next() to execute synchronously without microtask delay');
    assert.equal(captured, 'org_sync_1');
  });

  it('expressScopeMiddleware isolates real HTTP requests and rejects missing tenants with 401', async () => {
    const mw = expressScopeMiddleware<http.IncomingMessage, http.ServerResponse>({
      resolveTenant: (req) => {
        const auth = req.headers['x-verified-tenant'];
        return typeof auth === 'string' ? auth : null;
      },
    });

    const server = http.createServer((req, res) => {
      mw(req, res, (err) => {
        if (err) {
          res.statusCode = 500;
          res.end('error');
          return;
        }
        setTimeout(() => {
          res.statusCode = 200;
          res.end(requireTenantId());
        }, 5);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const [resA, resB, resMissing] = await Promise.all([
        fetch(baseUrl, { headers: { 'x-verified-tenant': 'org_express_a' } }),
        fetch(baseUrl, { headers: { 'x-verified-tenant': 'org_express_b' } }),
        fetch(baseUrl),
      ]);

      assert.equal(resA.status, 200);
      assert.equal(await resA.text(), 'org_express_a');
      assert.equal(resB.status, 200);
      assert.equal(await resB.text(), 'org_express_b');
      assert.equal(resMissing.status, 401);
    } finally {
      server.close();
    }
  });

  it('FIX-08: fastifyScopeHook persists AsyncLocalStorage across multi-tick async route handlers', async () => {
    const hook = fastifyScopeHook<{ user?: { orgId?: string } }>({
      resolveTenant: async (req) => req.user?.orgId ?? null,
    });

    // Simulate Fastify yielding between onRequest hook and async route handler
    const captured = await new Promise<string | undefined>((resolve, reject) => {
      hook({ user: { orgId: 'org_fastify_async' } }, {}, (err) => {
        if (err) return reject(err);
        setTimeout(async () => {
          await Promise.resolve();
          resolve(getScopeContext()?.tenantId);
        }, 5);
      });
    });
    assert.equal(captured, 'org_fastify_async');

    let statusSent = 0;
    let payloadSent: unknown;
    await new Promise<void>((resolve) => {
      hook(
        {},
        {
          code(code: number) {
            statusSent = code;
            return this;
          },
          send(body: unknown) {
            payloadSent = body;
            resolve();
          },
        },
        () => resolve()
      );
    });
    assert.equal(statusSent, 401);
    assert.equal((payloadSent as Record<string, unknown>).error, 'MISSING_CONTEXT');
  });

  it('honoScopeMiddleware isolates tenant context and returns 401 on missing tenant', async () => {
    const mw = honoScopeMiddleware<{
      tenant?: string;
      json: (obj: unknown, status?: number) => { obj: unknown; status?: number };
    }>({
      resolveTenant: (c) => c.tenant ?? null,
    });

    let inside = '';
    await mw({ tenant: 'org_hono_9', json: (obj, status) => ({ obj, status }) }, async () => {
      await Promise.resolve();
      inside = requireTenantId();
    });
    assert.equal(inside, 'org_hono_9');

    const missingResp = (await mw({ json: (obj, status) => ({ obj, status }) }, async () => {
      throw new Error('should not execute next()');
    })) as { obj: Record<string, unknown>; status: number };
    assert.equal(missingResp.status, 401);
    assert.equal(missingResp.obj.error, 'MISSING_CONTEXT');
  });

  it('withTenantAction wraps Next.js Server Actions and fails closed when unauthenticated', async () => {
    const deleteInvoice = withTenantAction(
      async (session: { orgId?: string }, _invoiceId: string) => session.orgId ?? null,
      async (_session: { orgId?: string }, invoiceId: string) => {
        return { deleted: invoiceId, tenant: requireTenantId() };
      }
    );

    const ok = await deleteInvoice({ orgId: 'org_next_7' }, 'inv_123');
    assert.deepEqual(ok, { deleted: 'inv_123', tenant: 'org_next_7' });

    await assert.rejects(() => deleteInvoice({}, 'inv_123'), MissingScopeContextError);
  });

  describe('unusable resolver results never reach the handler', () => {
    const unusable: Array<[string, () => unknown]> = [
      ['duplicate header array', () => ['org_a', 'org_b']],
      ['empty string', () => ''],
      ['whitespace', () => '  '],
      ['object without tenantId', () => ({ roles: ['admin'] })],
      ['number', () => 42],
      ['control character', () => 'org_a\0'],
      ['malformed roles', () => ({ tenantId: 'org_a', roles: 'admin' })],
      [
        'throwing resolver',
        () => {
          throw new Error('bad token');
        },
      ],
    ];
    for (const [name, resolve] of unusable) {
      for (const isAsync of [false, true]) {
        it(`${name} (${isAsync ? 'async' : 'sync'})`, async () => {
          const resolveTenant = (isAsync ? async () => resolve() : resolve) as () => string;
          const outcome = (start: (pass: () => void, stop: () => void) => void): Promise<string> =>
            new Promise((done) =>
              start(
                () => done('handler ran'),
                () => done('stopped')
              )
            );

          assert.equal(
            await outcome((pass, stop) => {
              const res = { status: () => res, json: stop };
              try {
                expressScopeMiddleware({ resolveTenant })({}, res, (err) =>
                  err ? stop() : pass()
                );
              } catch {
                stop(); // Express forwards synchronous throws to its error handler
              }
            }),
            'stopped'
          );
          assert.equal(
            await outcome((pass, stop) => {
              const reply = { code: () => reply, send: stop };
              fastifyScopeHook({ resolveTenant })({}, reply, (err) => (err ? stop() : pass()));
            }),
            'stopped'
          );
          await outcome((pass, stop) => {
            const c = { json: () => stop() };
            honoScopeMiddleware({ resolveTenant })(c, async () => pass()).catch(stop);
          }).then((r) => assert.equal(r, 'stopped'));
          await assert.rejects(withTenantAction(resolveTenant, () => 'handler ran')());
        });
      }
    }
  });

  it('expressScopeMiddleware forwards errors raised after an async resolveTenant to next(err)', async () => {
    const malformed = expressScopeMiddleware({
      resolveTenant: async () => ({ tenantId: 'org_a', roles: 'admin' as unknown as string[] }),
    });
    const malformedErr = await new Promise<unknown>((resolve) => malformed({}, {}, resolve));
    assert.ok(malformedErr instanceof MissingScopeContextError);

    const boom = new Error('onMissing failed');
    const throwing = expressScopeMiddleware({
      resolveTenant: async () => null,
      onMissing: () => {
        throw boom;
      },
    });
    assert.equal(await new Promise<unknown>((resolve) => throwing({}, {}, resolve)), boom);
  });

  it('fastifyScopeHook forwards errors raised after an async resolveTenant to done(err)', async () => {
    const malformed = fastifyScopeHook({
      resolveTenant: async () => ({ tenantId: 'org_a', roles: 'admin' as unknown as string[] }),
    });
    const malformedErr = await new Promise<unknown>((resolve) => malformed({}, {}, resolve));
    assert.ok(malformedErr instanceof MissingScopeContextError);

    const boom = new Error('onMissing failed');
    const throwing = fastifyScopeHook({
      resolveTenant: async () => null,
      onMissing: () => {
        throw boom;
      },
    });
    assert.equal(await new Promise<unknown>((resolve) => throwing({}, {}, resolve)), boom);
  });
});
