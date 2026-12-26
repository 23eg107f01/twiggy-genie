import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { createPrismaClient } from '../packages/database/src/index.js';
import { createPrismaCatalogRepository } from '../services/commerce-api/src/catalog.js';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';

const databaseUrl = getTestDatabaseUrl();
const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
const integration = describe.skipIf(!prisma);
let databaseConnectionVerified = false;

integration('PostgreSQL database constraints', () => {
  beforeAll(async () => {
    const probe = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
    try {
      await probe.connect();
      databaseConnectionVerified = true;
    } catch {
      throw new Error('PostgreSQL integration tests could not connect using TEST_DATABASE_URL.');
    } finally {
      await probe.end().catch(() => undefined);
    }
  }, 10_000);

  afterAll(async () => {
    if (databaseConnectionVerified) await prisma?.$disconnect();
  }, 10_000);

  it('contains the validated catalog counts after seeding', async () => {
    const [restaurants, dishes] = await Promise.all([
      prisma!.restaurant.count(),
      prisma!.dish.count(),
    ]);
    expect(restaurants).toBe(120);
    expect(dishes).toBe(3000);
  });

  it('serves the seeded restaurant and menu through the commerce repository', async () => {
    const catalog = createPrismaCatalogRepository(prisma!);
    const restaurant = await catalog.getRestaurant('R001');
    const menu = await catalog.listDishes('R001', { excludeAllergens: [] }, { limit: 25, offset: 0 });
    expect(restaurant?.city).toBe('Bengaluru');
    expect(restaurant?.dishCount).toBe(25);
    expect(menu.items).toHaveLength(25);
    expect(menu.total).toBe(25);
  });

  it('rejects a profile that points to another user’s delivery address', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const firstUser = await prisma!.user.create({ data: { id: `test-user-a-${suffix}`, email: `a-${suffix}@test.invalid` } });
    const secondUser = await prisma!.user.create({ data: { id: `test-user-b-${suffix}`, email: `b-${suffix}@test.invalid` } });
    try {
      const address = await prisma!.address.create({ data: { id: `test-address-${suffix}`, userId: secondUser.id, line1: 'Test', city: 'Test City' } });
      await expect(prisma!.userProfile.create({
        data: { id: `test-profile-${suffix}`, userId: firstUser.id, deliveryAddressId: address.id },
      })).rejects.toMatchObject({ code: 'P2003' });
    } finally {
      await prisma!.user.deleteMany({ where: { id: { in: [firstUser.id, secondUser.id] } } });
    }
  });
});
