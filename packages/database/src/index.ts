import { PrismaPg } from '@prisma/adapter-pg';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '../generated/client/client.js';

export { Prisma, PrismaClient } from '../generated/client/client.js';

export function getDatabaseUrl(): string | undefined {
  if (process.env['DATABASE_URL']) return process.env['DATABASE_URL'];
  try {
    const rootEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env');
    const line = readFileSync(rootEnvPath, 'utf8')
      .split(/\r?\n/)
      .find((entry) => /^\s*DATABASE_URL\s*=/.test(entry));
    const value = line?.slice(line.indexOf('=') + 1).trim();
    return value?.replace(/^("|')|("|')$/g, '') || undefined;
  } catch {
    return undefined;
  }
}

export function createPrismaClient(connectionString = getDatabaseUrl()) {
  if (!connectionString) throw new Error('DATABASE_URL is required to connect to PostgreSQL.');
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}
