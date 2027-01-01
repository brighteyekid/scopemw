// Generates the Prisma clients used by the integration tests and creates an empty SQLite database.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const db = path.resolve('node_modules/.scopemw/test.db');
fs.rmSync(db, { force: true });
const env = {
  ...process.env,
  SCOPEMW_SQLITE_URL: `file:${db}`,
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://unused',
  PRISMA_HIDE_UPDATE_MESSAGE: '1',
};
const prisma = (...args) =>
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', ...args], {
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
prisma('generate', '--schema', 'tests/prisma/sqlite.prisma');
prisma('generate', '--schema', 'tests/prisma/postgres.prisma');
prisma('db', 'push', '--schema', 'tests/prisma/sqlite.prisma', '--skip-generate');
