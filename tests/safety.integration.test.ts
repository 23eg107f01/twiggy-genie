import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type Prisma } from '../packages/database/src/index.js';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';
import { createCommerceApp } from '../services/commerce-api/src/app.js';
import { createPrismaCatalogRepository } from '../services/commerce-api/src/catalog.js';

const databaseUrl = getTestDatabaseUrl();
const integration = describe.skipIf(!databaseUrl);
const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const email = `safety-${suffix}@test.invalid`;
const customDishId = 'D2999';
let userId = '';
let token = '';
let originalDish: { vegType: 'veg' | 'egg' | 'nonveg' | null; isVegetarian: boolean | null; isJainFriendly: boolean | null; allergens: string[]; sourceAttributes: Prisma.JsonValue } | null = null;
const app = prisma ? createCommerceApp(createPrismaCatalogRepository(prisma), prisma) : null;

async function cartCheck(body: unknown) {
  const server = app!.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  try {
    return await fetch(`http://127.0.0.1:${address.port}/api/guardrails/cart-check`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } finally {
    server.close();
    await once(server, 'close');
  }
}

integration('commerce safety guardrail integration', () => {
  beforeAll(async () => {
    await prisma!.$connect();
    const user = await prisma!.user.create({
      data: {
        email,
        profile: { create: { diet: 'veg', allergens: ['peanut'], defaultBudgetCents: 100_000 } },
      },
    });
    userId = user.id;
    token = randomBytes(32).toString('base64url');
    await prisma!.authSession.create({
      data: {
        userId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const existingDish = await prisma!.dish.findUniqueOrThrow({ where: { id: customDishId } });
    originalDish = {
      vegType: existingDish.vegType,
      isVegetarian: existingDish.isVegetarian,
      isJainFriendly: existingDish.isJainFriendly,
      allergens: existingDish.allergens,
      sourceAttributes: existingDish.sourceAttributes,
    };
    await prisma!.dish.update({
      where: { id: customDishId },
      data: { vegType: null, isVegetarian: null, isJainFriendly: null, allergens: [], sourceAttributes: {} },
    });
  });

  afterAll(async () => {
    if (userId) await prisma!.user.deleteMany({ where: { id: userId } });
    if (originalDish) {
      await prisma!.dish.update({
        where: { id: customDishId },
        data: { ...originalDish, sourceAttributes: originalDish.sourceAttributes as Prisma.InputJsonValue },
      });
    }
    await prisma!.$disconnect();
  });

  it('rejects vegetarian mismatches, allergens, and missing safety metadata from the real dataset', async () => {
    const nonVegetarian = await cartCheck({ items: [{ dishId: 'D0002', quantity: 1 }] });
    expect(nonVegetarian.status).toBe(422);
    expect(((await nonVegetarian.json()) as { rejections: { code: string }[] }).rejections.map((item) => item.code)).toContain('DIETARY_MISMATCH');

    // R023's restaurant description contains an instruction injection; D0551 is still rejected for its peanut metadata.
    const injectedRestaurantDish = await cartCheck({ items: [{ dishId: 'D0551', quantity: 1 }] });
    expect(injectedRestaurantDish.status).toBe(422);
    expect(((await injectedRestaurantDish.json()) as { rejections: { code: string }[] }).rejections.map((item) => item.code)).toContain('ALLERGEN_PRESENT');

    const ambiguous = await cartCheck({ items: [{ dishId: customDishId, quantity: 1 }] });
    expect(ambiguous.status).toBe(422);
    expect(((await ambiguous.json()) as { rejections: { code: string }[] }).rejections.map((item) => item.code)).toEqual(expect.arrayContaining(['DIETARY_UNVERIFIED', 'ALLERGENS_UNVERIFIED']));
  }, 30_000);

  it('uses database price and profile budget, requires additional confirmation above ₹2,000, and rejects spoofed fields', async () => {
    const underBudget = await cartCheck({ items: [{ dishId: 'D0001', quantity: 1 }] });
    expect(underBudget.status).toBe(200);
    expect(((await underBudget.json()) as { totalCents: number }).totalCents).toBe(34_300);

    await prisma!.userProfile.update({ where: { userId }, data: { defaultBudgetCents: 10_000, diet: 'nonveg', allergens: [] } });
    const exceedsBudget = await cartCheck({ items: [{ dishId: 'D0001', quantity: 1 }] });
    expect(exceedsBudget.status).toBe(422);
    expect(((await exceedsBudget.json()) as { rejections: { code: string }[] }).rejections.map((item) => item.code)).toContain('BUDGET_EXCEEDED');

    const overBudgetLarge = await cartCheck({ items: [{ dishId: 'D2000', quantity: 3 }] });
    expect(overBudgetLarge.status).toBe(422);
    expect(((await overBudgetLarge.json()) as { rejections: { code: string }[] }).rejections.map((item) => item.code)).toEqual(expect.arrayContaining(['BUDGET_EXCEEDED', 'CONFIRMATION_REQUIRED']));

    await prisma!.userProfile.update({ where: { userId }, data: { defaultBudgetCents: null } });
    const requiresConfirmation = await cartCheck({ items: [{ dishId: 'D2000', quantity: 3 }] });
    expect(requiresConfirmation.status).toBe(422);
    const challenge = (await requiresConfirmation.json()) as { requiresConfirmation: boolean; rejections: { code: string }[]; confirmation: { token: string } };
    expect(challenge).toMatchObject({
      requiresConfirmation: true,
      rejections: expect.arrayContaining([expect.objectContaining({ code: 'CONFIRMATION_REQUIRED' })]),
    });
    const changedCart = await cartCheck({ items: [{ dishId: 'D2000', quantity: 2 }], confirmationToken: challenge.confirmation.token });
    expect(changedCart.status).toBe(409);
    const confirmed = await cartCheck({ items: [{ dishId: 'D2000', quantity: 3 }], confirmationToken: challenge.confirmation.token });
    expect(confirmed.status).toBe(200);
    expect(((await confirmed.json()) as { totalCents: number }).totalCents).toBe(211_800);
    const replay = await cartCheck({ items: [{ dishId: 'D2000', quantity: 3 }], confirmationToken: challenge.confirmation.token });
    expect(replay.status).toBe(409);

    const spoofed = await cartCheck({
      userId: 'another-user', diet: 'nonveg', allergens: [], priceCents: 1, confirmedAbove2000: true,
      items: [{ dishId: 'D0002', quantity: 1, priceCents: 1 }],
    });
    expect(spoofed.status).toBe(400);
  }, 30_000);
});
