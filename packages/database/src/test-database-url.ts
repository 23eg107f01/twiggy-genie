import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const localTestEnvPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../.env.test.local',
);

export function validateTestDatabaseUrl(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid local PostgreSQL URL for a test database.');
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid local PostgreSQL URL for a test database.');
  }

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !localHosts.has(url.hostname.toLowerCase()) ||
    url.port !== '5432' ||
    databaseName !== 'twiggy_genie_test' ||
    !url.username ||
    !url.password
  ) {
    throw new Error(
      'TEST_DATABASE_URL must include local credentials and target localhost:5432/twiggy_genie_test.',
    );
  }

  return connectionString;
}

function readLocalTestDatabaseUrl(): string | undefined {
  if (!existsSync(localTestEnvPath)) return undefined;

  const assignments = readFileSync(localTestEnvPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^\s*TEST_DATABASE_URL\s*=/.test(line));
  if (assignments.length > 1) {
    throw new Error(
      'The local test environment file must contain only one TEST_DATABASE_URL assignment.',
    );
  }

  const assignment = assignments[0];
  if (!assignment) return undefined;

  let value = assignment.slice(assignment.indexOf('=') + 1).trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  return value || undefined;
}

export function getTestDatabaseUrl(): string | undefined {
  const configured = process.env['TEST_DATABASE_URL'];
  const connectionString = configured || readLocalTestDatabaseUrl();
  return connectionString ? validateTestDatabaseUrl(connectionString) : undefined;
}
