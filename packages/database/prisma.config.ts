import { defineConfig } from '@prisma/prisma7/config';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTestDatabaseUrl } from './src/test-database-url.js';

function rootDatabaseUrl(): string {
  const testDatabaseUrl = getTestDatabaseUrl();
  if (testDatabaseUrl) return testDatabaseUrl;

  const configured = process.env['DATABASE_URL'];
  if (configured) return configured;
  try {
    const rootEnv = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../.env'), 'utf8');
    const line = rootEnv.split(/\r?\n/).find((entry) => /^\s*DATABASE_URL\s*=/.test(entry));
    const value = line?.slice(line.indexOf('=') + 1).trim();
    if (value) return value.replace(/^("|')|("|')$/g, '');
  } catch {
    // Use the local default so client generation and schema validation work without credentials.
  }
  return 'postgresql://localhost:5432/twiggy_genie';
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: rootDatabaseUrl() },
});
