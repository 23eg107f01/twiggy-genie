import { spawnSync } from 'node:child_process';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';

const testDatabaseUrl = getTestDatabaseUrl();
if (!testDatabaseUrl) {
  throw new Error(
    'Set TEST_DATABASE_URL to a local database whose name contains "test" before applying test migrations.',
  );
}

const prismaCommand = process.platform === 'win32' ? 'prisma7.cmd' : 'prisma7';
const options = {
  env: {
    ...process.env,
    DATABASE_URL: testDatabaseUrl,
    TEST_DATABASE_URL: testDatabaseUrl,
  },
  shell: process.platform === 'win32',
  stdio: 'inherit' as const,
};

const migration = spawnSync(prismaCommand, ['migrate', 'deploy'], options);
if (migration.error) throw migration.error;
if (migration.status !== 0) {
  process.exitCode = migration.status ?? 1;
} else {
  const status = spawnSync(prismaCommand, ['migrate', 'status'], options);
  if (status.error) throw status.error;
  process.exitCode = status.status ?? 1;
}
