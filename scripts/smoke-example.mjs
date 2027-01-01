// Installs the packed tarball into a copy of examples/hono-drizzle, boots it and attacks it over HTTP.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopemw-example-'));
let server;
try {
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', dir], { encoding: 'utf8' })
  );
  for (const file of ['package.json', 'server.js']) {
    fs.copyFileSync(path.join('examples/hono-drizzle', file), path.join(dir, file));
  }
  execFileSync('npm', ['install', '--no-audit', '--no-fund', path.join(dir, pack.filename)], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  server = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const base = await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      const match = /http:\/\/localhost:\d+/.exec(String(chunk));
      if (match) resolve(match[0]);
    });
    server.once('exit', (code) => reject(new Error(`Example exited with code ${code}`)));
    setTimeout(() => reject(new Error('Example did not start within 20 s')), 20_000).unref();
  });

  const call = async (token, url, body) => {
    const res = await fetch(base + url, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return [res.status, await res.json()];
  };
  const acme = { id: 'inv_a', tenantId: 'acme', title: 'Acme invoice' };
  assert.deepEqual(await call('token-acme', '/invoices'), [200, [acme]]);
  assert.equal((await call('token-acme', '/invoices/inv_g'))[0], 404);
  assert.equal((await call(undefined, '/invoices'))[0], 401);
  const spoof = { id: 'x', tenantId: 'globex', title: 'spoof' };
  assert.deepEqual(await call('token-acme', '/invoices', spoof), [
    403,
    { error: 'CROSS_TENANT_SPOOF' },
  ]);
  const [status, created] = await call('token-acme', '/invoices', { id: 'new', title: 'New' });
  assert.deepEqual([status, created.tenantId], [201, 'acme']);
  assert.equal((await call('token-globex', '/invoices'))[1].length, 1);
  console.log('Example smoke test: PASS (hono-drizzle, 6 checks)');
} finally {
  server?.removeAllListeners('exit');
  server?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
