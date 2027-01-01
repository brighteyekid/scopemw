import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoDir = process.cwd();
const packRaw = execFileSync('npm', ['pack', '--json'], { cwd: repoDir, encoding: 'utf8' });
const packInfo = JSON.parse(packRaw)[0];
const tarballPath = path.join(repoDir, packInfo.filename);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scopemw-smoke-'));

try {
  execFileSync('npm', ['init', '-y'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('npm', ['install', '--no-audit', '--no-fund', tarballPath], {
    cwd: tmpDir,
    stdio: 'ignore',
  });

  // Verify ESM import across root + all 7 subpaths & ensure internal helpers are NOT leaked
  execFileSync(
    'node',
    [
      '--input-type=module',
      '-e',
      `
      import * as rootEsm from 'scopemw';
      import { withTenant, requireTenantId, scopePrisma, withPrismaRls, createScopedDrizzle, createScopedDrizzleAsync, withDrizzleRls, createPolicyEvaluator, expressScopeMiddleware } from 'scopemw';
      import { scopePrisma as p1, withPrismaRls as p2, withTenant as pt } from 'scopemw/prisma';
      import { createScopedDrizzle as d1, createScopedDrizzleAsync as d1a, withDrizzleRls as d2, withTenant as dt } from 'scopemw/drizzle';
      import { expressScopeMiddleware as e1, fastifyScopeHook as f1, honoScopeMiddleware as h1, withTenantAction as n1, withTenant as ht } from 'scopemw/http';
      import { expressScopeMiddleware as e2 } from 'scopemw/express';
      import { fastifyScopeHook as f2 } from 'scopemw/fastify';
      import { honoScopeMiddleware as h2 } from 'scopemw/hono';
      import { withTenantAction as n2 } from 'scopemw/next';

      const forbidden = ['withInternalRlsBypass', 'isInternalRlsBypass', 'materialize', 'collectCursors', 'resolveRlsSettings', 'collectSchemaForeignKeys', 'relationsToLookUp'];
      for (const k of forbidden) {
        if (k in rootEsm) throw new Error('SECURITY VIOLATION: internal helper leaked on ESM root export: ' + k);
      }

      const id = withTenant('org_esm', () => requireTenantId());
      if (id !== 'org_esm') throw new Error('ESM context failed');
      const fns = [scopePrisma, withPrismaRls, createScopedDrizzle, createScopedDrizzleAsync, withDrizzleRls, createPolicyEvaluator, expressScopeMiddleware, p1, p2, pt, d1, d1a, d2, dt, e1, f1, h1, n1, ht, e2, f2, h2, n2];
      if (fns.some((fn) => typeof fn !== 'function')) throw new Error('Missing ESM export');
      console.log('ESM smoke test: PASS (8 entrypoints verified, 0 internal leaks)');
      `,
    ],
    { cwd: tmpDir, stdio: 'inherit' }
  );

  // Verify CJS require() across root + all 7 subpaths & ensure internal helpers are NOT leaked
  execFileSync(
    'node',
    [
      '-e',
      `
      const root = require('scopemw');
      const prisma = require('scopemw/prisma');
      const drizzle = require('scopemw/drizzle');
      const http = require('scopemw/http');
      const exp = require('scopemw/express');
      const fast = require('scopemw/fastify');
      const hono = require('scopemw/hono');
      const next = require('scopemw/next');

      const forbidden = ['withInternalRlsBypass', 'isInternalRlsBypass', 'materialize', 'collectCursors', 'resolveRlsSettings', 'collectSchemaForeignKeys', 'relationsToLookUp'];
      for (const k of forbidden) {
        if (k in root) throw new Error('SECURITY VIOLATION: internal helper leaked on CJS root export: ' + k);
      }

      const id = root.withTenant('org_cjs', () => root.requireTenantId());
      if (id !== 'org_cjs') throw new Error('CJS context failed');
      const fns = [
        root.scopePrisma, root.withPrismaRls, root.createScopedDrizzle, root.createScopedDrizzleAsync, root.withDrizzleRls, root.createPolicyEvaluator,
        prisma.scopePrisma, prisma.withPrismaRls, prisma.withTenant,
        drizzle.createScopedDrizzle, drizzle.createScopedDrizzleAsync, drizzle.withDrizzleRls, drizzle.withTenant,
        http.expressScopeMiddleware, http.fastifyScopeHook, http.honoScopeMiddleware, http.withTenantAction, http.withTenant,
        exp.expressScopeMiddleware, fast.fastifyScopeHook, hono.honoScopeMiddleware, next.withTenantAction
      ];
      if (fns.some((fn) => typeof fn !== 'function')) throw new Error('Missing CJS export');
      for (const [name, error] of Object.entries(root)) {
        if (!name.endsWith('Error') || name === 'ScopeError') continue;
        if (new error('message').name !== name) throw new Error('Minified error name: ' + name);
      }
      console.log('CJS smoke test: PASS (8 entrypoints verified, 0 internal leaks)');
      `,
    ],
    { cwd: tmpDir, stdio: 'inherit' }
  );

  // Type resolution for ESM and CommonJS consumers under every supported moduleResolution
  const subpaths = ['', '/prisma', '/drizzle', '/http', '/express', '/fastify', '/hono', '/next'];
  const source = subpaths
    .map(
      (p, i) =>
        `import { withTenant as t${i} } from 'scopemw${p}';\nconst r${i}: number = t${i}('a', () => 1);\nvoid r${i};`
    )
    .join('\n');
  for (const file of ['esm.mts', 'cjs.cts']) fs.writeFileSync(path.join(tmpDir, file), source);
  for (const [module, moduleResolution] of [
    ['NodeNext', 'NodeNext'],
    ['Node16', 'Node16'],
    ['ESNext', 'Bundler'],
  ]) {
    execFileSync(
      process.execPath,
      [
        path.join(repoDir, 'node_modules/typescript/bin/tsc'),
        '--noEmit',
        '--strict',
        '--target',
        'ES2022',
        '--types',
        'node',
        '--typeRoots',
        path.join(repoDir, 'node_modules/@types'),
        '--module',
        module,
        '--moduleResolution',
        moduleResolution,
        ...(module === 'ESNext' ? ['esm.mts'] : ['esm.mts', 'cjs.cts']),
      ],
      { cwd: tmpDir, stdio: 'inherit' }
    );
  }
  console.log('Type smoke test: PASS (8 entrypoints under NodeNext, Node16 and Bundler)');

  const stray = packInfo.files
    .map((f) => f.path)
    .filter((f) => !/^(dist\/(esm|cjs)\/|README\.md$|LICENSE$|package\.json$)/.test(f));
  if (stray.length > 0) throw new Error(`Unexpected files in tarball: ${stray.join(', ')}`);
  const deps = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8')).dependencies;
  if (Object.keys(deps ?? {}).length > 0) throw new Error('Runtime dependencies are not allowed');

  console.log(`Tarball size: ${packInfo.size} bytes (${(packInfo.size / 1024).toFixed(1)} KB)`);
  if (packInfo.size > 32_768) {
    throw new Error(`Packed tarball exceeded 32 KB budget: ${packInfo.size} bytes`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tarballPath, { force: true });
}
