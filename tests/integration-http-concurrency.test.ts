import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import Fastify from 'fastify';
import { Hono } from 'hono';
import {
  expressScopeMiddleware,
  fastifyScopeHook,
  honoScopeMiddleware,
  MissingScopeContextError,
  requireTenantId,
  withTenantAction,
} from '../src/index.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const STORE: Record<string, string> = {
  org_alpha: 'SECRET_ALPHA_DATA',
  org_beta: 'SECRET_BETA_DATA',
};

async function runStaggeredTenantWork(
  reqIndex: number
): Promise<{ tenantId: string; secret: string }> {
  const t0 = requireTenantId();
  await delay(1 + (reqIndex % 10));
  const t1 = requireTenantId();
  await Promise.resolve();
  await delay(1 + ((reqIndex * 3) % 7));
  const t2 = requireTenantId();

  assert.equal(t0, t1, `Tenant drift between step 0 and 1 on req ${reqIndex}`);
  assert.equal(t1, t2, `Tenant drift between step 1 and 2 on req ${reqIndex}`);

  return { tenantId: t2, secret: STORE[t2] ?? 'UNKNOWN' };
}

describe('Real-Engine Integration: Express, Fastify & Hono 300-way Concurrency Load', () => {
  it('Express: 300 concurrent interleaved requests (sync + async resolvers) have 0 context leaks & 401 on missing auth', async () => {
    for (const asyncResolver of [false, true]) {
      const app = express();
      app.use(
        expressScopeMiddleware({
          resolveTenant: asyncResolver
            ? async (req: any) => {
                await delay(1);
                return (req.headers?.['x-verified-org'] as string | undefined) ?? undefined;
              }
            : (req: any) => (req.headers?.['x-verified-org'] as string | undefined) ?? undefined,
        }) as unknown as express.RequestHandler
      );

      app.get('/data/:idx', async (req, res) => {
        const idx = Number(req.params.idx);
        const result = await runStaggeredTenantWork(idx);
        res.status(200).json(result);
      });

      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });

      try {
        const { port } = server.address() as AddressInfo;
        const base = `http://127.0.0.1:${port}`;

        // Missing auth -> 401
        const unauthRes = await fetch(`${base}/data/0`);
        assert.equal(unauthRes.status, 401);

        // 300 interleaved requests (150 org_alpha, 150 org_beta)
        const jobs = Array.from({ length: 300 }, async (_, idx) => {
          const expectedTenant = idx % 2 === 0 ? 'org_alpha' : 'org_beta';
          const res = await fetch(`${base}/data/${idx}`, {
            headers: { 'x-verified-org': expectedTenant },
          });
          assert.equal(res.status, 200);
          const body = (await res.json()) as { tenantId: string; secret: string };
          assert.equal(body.tenantId, expectedTenant);
          assert.equal(body.secret, STORE[expectedTenant]);
        });

        await Promise.all(jobs);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('Fastify: 300 concurrent interleaved requests (sync + async resolvers) over live HTTP have 0 leaks & 401 on missing auth', async () => {
    for (const asyncResolver of [false, true]) {
      const fastify = Fastify({ logger: false, forceCloseConnections: true });
      fastify.addHook(
        'onRequest',
        fastifyScopeHook({
          resolveTenant: asyncResolver
            ? async (req: any) => {
                await delay(1);
                return (req.headers?.['x-verified-org'] as string | undefined) ?? undefined;
              }
            : (req: any) => (req.headers?.['x-verified-org'] as string | undefined) ?? undefined,
        }) as never
      );

      fastify.get('/data/:idx', async (request) => {
        const idx = Number((request.params as { idx: string }).idx);
        return runStaggeredTenantWork(idx);
      });

      const address = await fastify.listen({ port: 0, host: '127.0.0.1' });

      try {
        // Missing auth -> 401
        const unauth = await fetch(`${address}/data/0`);
        assert.equal(unauth.status, 401);

        // 300 interleaved requests
        const jobs = Array.from({ length: 300 }, async (_, idx) => {
          const expectedTenant = idx % 2 === 0 ? 'org_alpha' : 'org_beta';
          const res = await fetch(`${address}/data/${idx}`, {
            headers: { 'x-verified-org': expectedTenant },
          });
          assert.equal(res.status, 200);
          const body = (await res.json()) as { tenantId: string; secret: string };
          assert.equal(body.tenantId, expectedTenant);
          assert.equal(body.secret, STORE[expectedTenant]);
        });

        await Promise.all(jobs);
      } finally {
        await fastify.close();
      }
    }
  });

  it('Hono: 300 concurrent interleaved requests via app.request() have 0 context leaks & 401 on missing auth', async () => {
    const app = new Hono();
    app.use(
      '*',
      honoScopeMiddleware({
        resolveTenant: (c: any) => c.req.header('x-verified-org') ?? undefined,
      }) as never
    );

    app.get('/data/:idx', async (c) => {
      const idx = Number(c.req.param('idx'));
      const result = await runStaggeredTenantWork(idx);
      return c.json(result, 200);
    });

    // Missing auth -> 401
    const unauth = await app.request('/data/0');
    assert.equal(unauth.status, 401);

    // 300 interleaved requests
    const jobs = Array.from({ length: 300 }, async (_, idx) => {
      const expectedTenant = idx % 2 === 0 ? 'org_alpha' : 'org_beta';
      const res = await app.request(`/data/${idx}`, {
        headers: { 'x-verified-org': expectedTenant },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { tenantId: string; secret: string };
      assert.equal(body.tenantId, expectedTenant);
      assert.equal(body.secret, STORE[expectedTenant]);
    });

    await Promise.all(jobs);
  });

  it('Fastify: 50 concurrent interleaved requests with randomized async resolveTenant delays have 0 context bleed', async () => {
    const fastify = Fastify({ logger: false, forceCloseConnections: true });
    fastify.addHook(
      'onRequest',
      fastifyScopeHook({
        resolveTenant: async (req: any) => {
          const jitter = 1 + (Number(req.headers?.['x-jitter'] ?? 1) % 15);
          await delay(jitter);
          return (req.headers?.['x-verified-org'] as string | undefined) ?? undefined;
        },
      }) as never
    );

    fastify.get('/jitter/:idx', async (request) => {
      const idx = Number((request.params as { idx: string }).idx);
      return runStaggeredTenantWork(idx);
    });

    const address = await fastify.listen({ port: 0, host: '127.0.0.1' });
    try {
      const tenants = ['org_alpha', 'org_beta'];
      const jobs = Array.from({ length: 50 }, async (_, idx) => {
        const expectedTenant = tenants[idx % tenants.length]!;
        const res = await fetch(`${address}/jitter/${idx}`, {
          headers: {
            'x-verified-org': expectedTenant,
            'x-jitter': String(((idx * 7) % 15) + 1),
          },
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as { tenantId: string; secret: string };
        assert.equal(body.tenantId, expectedTenant);
        assert.equal(body.secret, STORE[expectedTenant]);
      });
      await Promise.all(jobs);
    } finally {
      await fastify.close();
    }
  });
});

describe('HTTP adapters: 100 randomized requests across 10 tenants', () => {
  const TENANTS = Array.from({ length: 10 }, (_, i) => `org_${i}`);
  const resolveTenant = async (req: { headers: Record<string, unknown> }) => {
    await delay(Math.random() * 5);
    return req.headers['x-verified-org'] as string;
  };
  const work = async (): Promise<string[]> => {
    const seen = [requireTenantId()];
    for (let i = 0; i < 8; i++) {
      await (Math.random() < 0.5 ? delay(Math.random() * 8) : Promise.resolve());
      await new Promise<void>((resolve) =>
        Math.random() < 0.5 ? setImmediate(resolve) : queueMicrotask(resolve)
      );
      seen.push(requireTenantId());
    }
    return seen;
  };
  const storm = async (send: (tenant: string) => Promise<string[]>): Promise<void> => {
    await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const tenant = TENANTS[i % TENANTS.length]!;
        assert.deepEqual(await send(tenant), Array(9).fill(tenant));
      })
    );
  };
  // A body larger than one socket chunk: the scope must survive body parsing.
  const body = JSON.stringify({ x: 'y'.repeat(100_000) });
  const post = (url: string) => async (tenant: string) =>
    (await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-verified-org': tenant },
      body,
    }).then((r) => r.json())) as string[];

  it('Express', async () => {
    const app = express();
    app.use(expressScopeMiddleware({ resolveTenant }) as unknown as express.RequestHandler);
    app.use(express.json({ limit: '1mb' }));
    app.post('/', async (_req, res) => void res.json(await work()));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      await storm(post(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('Fastify, from every hook stage', async () => {
    for (const hook of ['onRequest', 'preValidation', 'preHandler'] as const) {
      const app = Fastify({ forceCloseConnections: true });
      app.addHook(hook as 'onRequest', fastifyScopeHook({ resolveTenant }) as never);
      app.post('/', () => work());
      const url = await app.listen({ port: 0, host: '127.0.0.1' });
      try {
        await storm(post(url));
      } finally {
        await app.close();
      }
    }
  });

  it('Hono', async () => {
    const app = new Hono();
    app.use(
      honoScopeMiddleware({
        resolveTenant: (c: any) =>
          resolveTenant({ headers: { 'x-verified-org': c.req.header('x-verified-org') } }),
      }) as never
    );
    app.post('/', async (c) => c.json(await work()));
    await storm(
      async (tenant) =>
        (await (
          await app.request('/', { method: 'POST', headers: { 'x-verified-org': tenant } })
        ).json()) as string[]
    );
  });

  it('Next.js server actions', async () => {
    const action = withTenantAction(
      (tenant: string) => resolveTenant({ headers: { 'x-verified-org': tenant } }),
      () => work()
    );
    await storm(action);
  });

  it('no adapter leaves a scope behind', () => {
    assert.throws(() => requireTenantId(), MissingScopeContextError);
  });
});
