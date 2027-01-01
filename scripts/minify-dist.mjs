import { buildSync } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

function compactDts(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      compactDts(full);
    } else if (entry.name.endsWith('.d.ts')) {
      const dts = fs.readFileSync(full, 'utf8');
      const compact =
        dts
          .replace(/\/\*\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
          .replace(/^\s+/gm, '')
          .replace(/\n{2,}/g, '\n')
          .trim() + '\n';
      fs.writeFileSync(full, compact);
    } else if (entry.name.endsWith('.js')) {
      fs.unlinkSync(full);
    }
  }
}

// 1. Compact .d.ts files emitted by tsc and remove unbundled intermediate .js files
compactDts(path.resolve('dist/esm'));
compactDts(path.resolve('dist/cjs'));

// CommonJS consumers under node16/nodenext need declarations inside a "type": "commonjs" scope
fs.cpSync('dist/esm', 'dist/cjs', { recursive: true });

// 2. Build single canonical CJS bundle (eliminates dual-package AsyncLocalStorage hazard + cuts tarball ~45%)
buildSync({
  entryPoints: ['src/index.ts'],
  bundle: true,
  minify: true,
  legalComments: 'none',
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  external: ['node:*', 'drizzle-orm'],
  outfile: 'dist/cjs/index.js',
});

// 3. Read exact public runtime exports from dist/cjs/index.js and emit ESM wrapper (zero internal leaks)
const { createRequire } = await import('node:module');
const req = createRequire(import.meta.url);
const cjsMod = req(path.resolve('dist/cjs/index.js'));
const rootExports = Object.keys(cjsMod).filter((k) => k !== '__esModule' && k !== 'default');

fs.writeFileSync(
  path.resolve('dist/esm/index.js'),
  `import m from "../cjs/index.js";\nexport const {${rootExports.join(',')}}=m;\n`
);

// 4. Emit thin subpath adapter entrypoints delegating to the canonical bundle (all 8 exports)
const adapters = {
  prisma: [
    'createPrismaScopeExtension',
    'scopePrisma',
    'withPrismaRls',
    'getScopeContext',
    'requireTenantId',
    'unsafeBypass',
    'unsafeSwitchTenant',
    'withScope',
    'withTenant',
  ],
  drizzle: [
    'createScopedDrizzle',
    'createScopedDrizzleAsync',
    'withDrizzleRls',
    'getScopeContext',
    'requireTenantId',
    'unsafeBypass',
    'unsafeSwitchTenant',
    'withScope',
    'withTenant',
  ],
  http: [
    'expressScopeMiddleware',
    'fastifyScopeHook',
    'honoScopeMiddleware',
    'withTenantAction',
    'getScopeContext',
    'requireTenantId',
    'unsafeBypass',
    'unsafeSwitchTenant',
    'withScope',
    'withTenant',
  ],
};

fs.mkdirSync(path.resolve('dist/esm/adapters'), { recursive: true });
fs.mkdirSync(path.resolve('dist/cjs/adapters'), { recursive: true });

for (const [name, exportsList] of Object.entries(adapters)) {
  const esmShim = `export {${exportsList.join(',')}} from "../index.js";\n`;
  fs.writeFileSync(path.resolve(`dist/esm/adapters/${name}.js`), esmShim);

  const cjsProps = exportsList.map((k) => `${k}:m.${k}`).join(',');
  const cjsShim = `"use strict";const m=require("../index.js");module.exports={${cjsProps}};\n`;
  fs.writeFileSync(path.resolve(`dist/cjs/adapters/${name}.js`), cjsShim);
}
