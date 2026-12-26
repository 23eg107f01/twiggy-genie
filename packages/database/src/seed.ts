import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrismaClient } from './index.js';
import { parseDataset } from './dataset.js';
import type { Prisma } from '../generated/client/client.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { restaurants, dishes, report } = await parseDataset();
const reportPath = resolve(projectRoot, 'data/validation-report.json');
await mkdir(dirname(reportPath), { recursive: true });
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
if (!report.passed) {
  throw new Error(`Dataset validation failed with ${report.invalidRows.length} invalid row(s) and ${report.sourceMismatches.length} JSON/CSV mismatch(es). See ${reportPath}. No database writes were made.`);
}

let databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  try {
    const envFile = await readFile(resolve(projectRoot, '.env'), 'utf8');
    const line = envFile.split(/\r?\n/).find((entry) => entry.startsWith('DATABASE_URL='));
    databaseUrl = line?.slice('DATABASE_URL='.length).trim().replace(/^("|')|("|')$/g, '');
  } catch {
    // The explicit error below explains which connection setting is needed.
  }
}
if (!databaseUrl) throw new Error('Set DATABASE_URL or add it to the root .env file before seeding.');
const prisma = createPrismaClient(databaseUrl);
const chunkSize = 25;
const transactionOptions = { maxWait: 20_000, timeout: 60_000 };
try {
  for (let offset = 0; offset < restaurants.length; offset += chunkSize) {
    const batch = restaurants.slice(offset, offset + chunkSize);
    await prisma.$transaction(batch.map((restaurant) => prisma.restaurant.upsert({
      where: { id: restaurant.id },
      create: { ...restaurant, sourceAttributes: restaurant.sourceAttributes as Prisma.InputJsonObject },
      update: { ...restaurant, sourceAttributes: restaurant.sourceAttributes as Prisma.InputJsonObject },
    })), transactionOptions);
  }
  for (let offset = 0; offset < dishes.length; offset += chunkSize) {
    const batch = dishes.slice(offset, offset + chunkSize);
    await prisma.$transaction(batch.map((dish) => prisma.dish.upsert({
      where: { id: dish.id },
      create: { ...dish, sourceAttributes: dish.sourceAttributes as Prisma.InputJsonObject },
      update: { ...dish, sourceAttributes: dish.sourceAttributes as Prisma.InputJsonObject },
    })), transactionOptions);
  }
  const [restaurantCount, dishCount] = await Promise.all([
    prisma.restaurant.count(),
    prisma.dish.count(),
  ]);
  const result = {
    dataset: report.counts,
    database: { restaurants: restaurantCount, dishes: dishCount },
    verified: restaurantCount === report.counts.restaurants && dishCount === report.counts.dishes,
    validationReport: reportPath,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.verified) throw new Error('Database catalog counts do not match the validated dataset.');
} finally {
  await prisma.$disconnect();
}
