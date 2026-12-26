import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../packages/database/src/index.js';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';
import { createCommerceApp } from '../services/commerce-api/src/app.js';
import { createPrismaCatalogRepository } from '../services/commerce-api/src/catalog.js';

const databaseUrl = getTestDatabaseUrl();
const integration = describe.skipIf(!databaseUrl);
const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
const app = prisma ? createCommerceApp(createPrismaCatalogRepository(prisma), prisma) : null;
const prefix = `commerce-${Date.now()}-`;
let restaurantId = '';
let restaurantFee: number | null = null;
let firstDishId = '';
let secondDishId = '';
let peanutDishId = '';
let closedDishId = '';
let unavailableDishId = '';
let unavailableDishPrevious: boolean | null = null;
let server: Server | null = null;
let differentRestaurantDishId = '';

async function account(
  options: {
    diet?: 'veg' | 'nonveg' | 'jain' | 'eggetarian';
    allergens?: string[];
    budget?: number | null;
  } = {},
) {
  const email = `${prefix}${Math.random().toString(36).slice(2)}@test.invalid`;
  const user = await prisma!.user.create({
    data: {
      email,
      profile: {
        create: {
          diet: options.diet ?? 'nonveg',
          allergens: options.allergens ?? [],
          defaultBudgetCents: options.budget ?? null,
        },
      },
    },
  });
  const address = await prisma!.address.create({
    data: {
      userId: user.id,
      label: 'Test home',
      line1: '10 MG Road',
      city: 'Bengaluru',
      latitude: 12.9716,
      longitude: 77.5946,
    },
  });
  await prisma!.userProfile.update({
    where: { userId: user.id },
    data: { deliveryAddressId: address.id },
  });
  const token = randomBytes(32).toString('base64url');
  await prisma!.authSession.create({
    data: {
      userId: user.id,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  return { userId: user.id, token };
}

async function request(
  token: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
) {
  const address = server?.address() as AddressInfo | null;
  if (!address) throw new Error('Commerce integration server is not running.');
  return fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function add(token: string, dishId = firstDishId, quantity = 1) {
  return request(token, '/api/cart/items', { method: 'POST', body: { dishId, quantity } });
}

async function seedCartItem(userId: string, dishId: string) {
  const dish = await prisma!.dish.findUniqueOrThrow({
    where: { id: dishId },
    select: { restaurantId: true },
  });
  await prisma!.cart.create({
    data: {
      userId,
      restaurantId: dish.restaurantId,
      items: { create: { dishId, quantity: 1 } },
    },
  });
}

async function preview(token: string) {
  return request(token, '/api/orders/preview', { method: 'POST', body: {} });
}

async function place(
  token: string,
  data: { confirmationId: string; highValueConfirmationToken?: string; idempotencyKey?: string },
) {
  return request(token, '/api/orders', {
    method: 'POST',
    body: {
      confirmationId: data.confirmationId,
      ...(data.highValueConfirmationToken
        ? { highValueConfirmationToken: data.highValueConfirmationToken }
        : {}),
      idempotencyKey: data.idempotencyKey ?? randomBytes(12).toString('hex'),
    },
  });
}

integration('authenticated cart and order workflows', () => {
  beforeAll(async () => {
    await prisma!.$connect();
    const restaurant = await prisma!.restaurant.findFirstOrThrow({
      where: { id: 'R001', isOpen: true },
    });
    restaurantId = restaurant.id;
    restaurantFee = restaurant.deliveryFeeCents;
    await prisma!.restaurant.update({ where: { id: restaurantId }, data: { deliveryFeeCents: 0 } });
    const dishes = await prisma!.dish.findMany({ where: { restaurantId }, orderBy: { id: 'asc' } });
    firstDishId = dishes.find((dish) => dish.isAvailable !== false)!.id;
    secondDishId = dishes.find((dish) => dish.id !== firstDishId && dish.isAvailable !== false)!.id;
    peanutDishId = (await prisma!.dish.findUniqueOrThrow({ where: { id: 'D0010' } })).id;
    const closedRestaurant = await prisma!.restaurant.findFirstOrThrow({
      where: { isOpen: false },
      select: { id: true },
    });
    closedDishId = (
      await prisma!.dish.findFirstOrThrow({ where: { restaurantId: closedRestaurant.id } })
    ).id;
    const otherOpen = await prisma!.restaurant.findFirstOrThrow({
      where: { isOpen: true, id: { not: restaurantId } },
      select: { id: true },
    });
    differentRestaurantDishId = (
      await prisma!.dish.findFirstOrThrow({ where: { restaurantId: otherOpen.id } })
    ).id;
    const unavailable = await prisma!.dish.findFirstOrThrow({
      where: { restaurantId, id: { notIn: [firstDishId, secondDishId] } },
    });
    unavailableDishId = unavailable.id;
    unavailableDishPrevious = unavailable.isAvailable;
    await prisma!.dish.update({ where: { id: unavailableDishId }, data: { isAvailable: false } });
    server = app!.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }, 30_000);

  afterAll(async () => {
    if (server) {
      server.close();
      await once(server, 'close');
    }
    if (unavailableDishId)
      await prisma!.dish.update({
        where: { id: unavailableDishId },
        data: { isAvailable: unavailableDishPrevious },
      });
    if (restaurantId)
      await prisma!.restaurant.update({
        where: { id: restaurantId },
        data: { deliveryFeeCents: restaurantFee },
      });
    await prisma!.user.deleteMany({ where: { email: { startsWith: prefix } } });
    await prisma!.$disconnect();
  });

  it('scopes cart ownership, enforces one restaurant, and rejects invalid/unavailable/closed items', async () => {
    const owner = await account();
    const other = await account();
    expect((await add(owner.token, firstDishId, 2)).status).toBe(201);
    expect(
      (
        (await (await request(owner.token, '/api/cart')).json()) as {
          cart: { items: { quantity: number }[] };
        }
      ).cart.items[0]?.quantity,
    ).toBe(2);
    expect(
      (
        await request(owner.token, `/api/cart/items/${firstDishId}`, {
          method: 'PUT',
          body: { quantity: 3 },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        (await (await request(owner.token, '/api/cart')).json()) as {
          cart: { items: { quantity: number }[] };
        }
      ).cart.items[0]?.quantity,
    ).toBe(3);
    expect(
      ((await (await request(other.token, '/api/cart')).json()) as { cart: { id: string | null } })
        .cart.id,
    ).toBeNull();
    expect(
      (
        await request(other.token, `/api/cart/items/${firstDishId}`, {
          method: 'PUT',
          body: { quantity: 4 },
        })
      ).status,
    ).toBe(404);
    expect((await add(owner.token, differentRestaurantDishId)).status).toBe(409);
    expect(
      (
        await request(owner.token, `/api/cart/items/${firstDishId}`, {
          method: 'PUT',
          body: { quantity: 0 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(owner.token, '/api/cart/items', {
          method: 'POST',
          body: {
            dishId: firstDishId,
            quantity: 1,
            priceCents: 1,
            restaurantId,
            userId: other.userId,
          },
        })
      ).status,
    ).toBe(400);
    expect((await add(owner.token, unavailableDishId)).status).toBe(409);
    expect((await add(owner.token, closedDishId)).status).toBe(409);
    expect(
      (await request(owner.token, `/api/cart/items/${firstDishId}`, { method: 'DELETE' })).status,
    ).toBe(200);
    expect((await request(owner.token, '/api/cart', { method: 'DELETE' })).status).toBe(200);
  }, 30_000);

  it('applies shared dietary, allergen, and budget policies during order preview', async () => {
    const vegetarian = await account({ diet: 'veg' });
    // Seed persisted unsafe state to exercise preview revalidation; addItem rejects this earlier.
    await seedCartItem(vegetarian.userId, 'D0002');
    const dietary = await preview(vegetarian.token);
    expect(dietary.status).toBe(422);
    expect(
      ((await dietary.json()) as { rejections: { code: string }[] }).rejections.map(
        (item) => item.code,
      ),
    ).toContain('DIETARY_MISMATCH');

    const allergic = await account({ diet: 'veg', allergens: ['peanut'] });
    await seedCartItem(allergic.userId, peanutDishId);
    const allergen = await preview(allergic.token);
    expect(allergen.status).toBe(422);
    expect(
      ((await allergen.json()) as { rejections: { code: string }[] }).rejections.map(
        (item) => item.code,
      ),
    ).toContain('ALLERGEN_PRESENT');

    const budget = await account({ diet: 'nonveg', budget: 100 });
    await seedCartItem(budget.userId, firstDishId);
    const overBudget = await preview(budget.token);
    expect(overBudget.status).toBe(422);
    expect(
      ((await overBudget.json()) as { rejections: { code: string }[] }).rejections.map(
        (item) => item.code,
      ),
    ).toContain('BUDGET_EXCEEDED');
  }, 30_000);

  it('does not invent a delivery fee when restaurant fee data is missing', async () => {
    const owner = await account();
    await add(owner.token);
    await prisma!.restaurant.update({
      where: { id: restaurantId },
      data: { deliveryFeeCents: null },
    });
    try {
      const response = await preview(owner.token);
      const body = (await response.json()) as {
        placeable: boolean;
        totalCents: number | null;
        deliveryFeeCents: number | null;
        rejections: { code: string }[];
      };
      expect(body).toMatchObject({ placeable: false, totalCents: null, deliveryFeeCents: null });
      expect(body.rejections.map((item) => item.code)).toContain('DELIVERY_FEE_UNAVAILABLE');
    } finally {
      await prisma!.restaurant.update({
        where: { id: restaurantId },
        data: { deliveryFeeCents: 0 },
      });
    }
  }, 30_000);

  it('calculates current database prices, persists an immutable snapshot, and scopes history/details', async () => {
    const owner = await account();
    const other = await account();
    const dish = await prisma!.dish.findUniqueOrThrow({ where: { id: firstDishId } });
    await add(owner.token, firstDishId, 2);
    await prisma!.restaurant.update({
      where: { id: restaurantId },
      data: { deliveryFeeCents: 500 },
    });
    const previewResponse = await preview(owner.token);
    expect(previewResponse.status).toBe(200);
    const previewBody = (await previewResponse.json()) as {
      confirmationId: string;
      subtotalCents: number;
      deliveryFeeCents: number;
      totalCents: number;
      deliveryEtaMinutes: number | null;
    };
    expect(previewBody).toMatchObject({
      subtotalCents: dish.priceCents * 2,
      deliveryFeeCents: 500,
      totalCents: dish.priceCents * 2 + 500,
    });
    expect(previewBody.deliveryEtaMinutes).toEqual(expect.any(Number));
    const placed = await place(owner.token, { confirmationId: previewBody.confirmationId });
    await prisma!.restaurant.update({ where: { id: restaurantId }, data: { deliveryFeeCents: 0 } });
    expect(placed.status).toBe(201);
    const order = (
      (await placed.json()) as {
        order: {
          id: string;
          status: string;
          totalCents: number;
          items: { unitPriceCents: number; quantity: number }[];
          deliveryAddressSnapshot: { line1: string };
        };
      }
    ).order;
    expect(order).toMatchObject({
      status: 'PLACED',
      totalCents: dish.priceCents * 2 + 500,
      deliveryAddressSnapshot: { line1: '10 MG Road' },
    });
    expect(order.items[0]).toMatchObject({ unitPriceCents: dish.priceCents, quantity: 2 });
    const detail = await request(owner.token, `/api/orders/${order.id}`);
    expect(detail.status).toBe(200);
    expect((await request(other.token, `/api/orders/${order.id}`)).status).toBe(404);
    const history = await request(owner.token, '/api/orders');
    expect(((await history.json()) as { pagination: { total: number } }).pagination.total).toBe(1);
    expect((await request(other.token, '/api/orders')).status).toBe(200);
  }, 30_000);

  it('rejects forged, expired, wrong-user, stale-cart, and stale-price confirmations', async () => {
    const owner = await account();
    const other = await account();
    await add(owner.token);
    const forged = await place(owner.token, {
      confirmationId: randomBytes(32).toString('base64url'),
    });
    expect(forged.status).toBe(409);

    const expiryPreview = (await preview(owner.token)).json() as Promise<{
      confirmationId: string;
    }>;
    const expiryId = (await expiryPreview).confirmationId;
    await prisma!.checkoutConfirmation.update({
      where: { tokenHash: createHash('sha256').update(expiryId).digest('hex') },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await place(owner.token, { confirmationId: expiryId })).status).toBe(409);

    const freshOwner = await account();
    await add(freshOwner.token);
    const wrongUserPreview = (await (await preview(freshOwner.token)).json()) as {
      confirmationId: string;
    };
    expect(
      (await place(other.token, { confirmationId: wrongUserPreview.confirmationId })).status,
    ).toBe(409);
    expect(
      (
        await request(freshOwner.token, '/api/cart/items', {
          method: 'POST',
          body: { dishId: secondDishId, quantity: 1 },
        })
      ).status,
    ).toBe(201);
    expect(
      (await place(freshOwner.token, { confirmationId: wrongUserPreview.confirmationId })).status,
    ).toBe(409);

    const priceOwner = await account();
    await add(priceOwner.token);
    const pricePreview = (await (await preview(priceOwner.token)).json()) as {
      confirmationId: string;
    };
    const oldPrice = (
      await prisma!.dish.findUniqueOrThrow({
        where: { id: firstDishId },
        select: { priceCents: true },
      })
    ).priceCents;
    await prisma!.dish.update({ where: { id: firstDishId }, data: { priceCents: oldPrice + 101 } });
    try {
      expect(
        (await place(priceOwner.token, { confirmationId: pricePreview.confirmationId })).status,
      ).toBe(409);
    } finally {
      await prisma!.dish.update({ where: { id: firstDishId }, data: { priceCents: oldPrice } });
    }
  }, 90_000);

  it('requires both preview and high-value confirmation for totals above INR 2,000', async () => {
    const owner = await account();
    const original = (
      await prisma!.dish.findUniqueOrThrow({
        where: { id: firstDishId },
        select: { priceCents: true },
      })
    ).priceCents;
    await prisma!.dish.update({ where: { id: firstDishId }, data: { priceCents: 210_000 } });
    try {
      await add(owner.token, firstDishId);
      const response = await preview(owner.token);
      const body = (await response.json()) as {
        confirmationId: string;
        highValueConfirmationToken: string;
        requiresHighValueConfirmation: boolean;
      };
      expect(body.requiresHighValueConfirmation).toBe(true);
      expect((await place(owner.token, { confirmationId: body.confirmationId })).status).toBe(409);
      const placed = await place(owner.token, {
        confirmationId: body.confirmationId,
        highValueConfirmationToken: body.highValueConfirmationToken,
      });
      expect(placed.status).toBe(201);
      expect(
        (
          await place(owner.token, {
            confirmationId: body.confirmationId,
            highValueConfirmationToken: body.highValueConfirmationToken,
          })
        ).status,
      ).toBe(409);
    } finally {
      await prisma!.dish.update({ where: { id: firstDishId }, data: { priceCents: original } });
    }
  }, 30_000);

  it('prevents concurrent duplicate placement and runs each simulated lifecycle transition', async () => {
    const owner = await account();
    await add(owner.token);
    const previewBody = (await (await preview(owner.token)).json()) as { confirmationId: string };
    const attempts = await Promise.all([
      place(owner.token, {
        confirmationId: previewBody.confirmationId,
        idempotencyKey: `concurrent-a-${Date.now()}`,
      }),
      place(owner.token, {
        confirmationId: previewBody.confirmationId,
        idempotencyKey: `concurrent-b-${Date.now()}`,
      }),
    ]);
    expect(attempts.filter((response) => response.status === 201)).toHaveLength(1);
    expect(attempts.filter((response) => response.status === 409)).toHaveLength(1);
    const placed = (await attempts.find((response) => response.status === 201)!.json()) as {
      order: { id: string };
    };
    await prisma!.order.update({
      where: { id: placed.order.id },
      data: { placedAt: new Date(Date.now() - 5 * 60 * 1000) },
    });
    const statusResponse = await request(owner.token, `/api/orders/${placed.order.id}/status`);
    const status = (await statusResponse.json()) as {
      status: string;
      simulated: boolean;
      statusHistory: { status: string }[];
    };
    expect(status).toMatchObject({ status: 'DELIVERED', simulated: true });
    expect(status.statusHistory.map((item) => item.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
    expect(
      (
        await request(owner.token, `/api/orders/${placed.order.id}/cancel`, {
          method: 'POST',
          body: {},
        })
      ).status,
    ).toBe(409);
  }, 30_000);

  it('allows cancellation before dispatch and rejects cancellation by another user', async () => {
    const owner = await account();
    const other = await account();
    await add(owner.token);
    const previewBody = (await (await preview(owner.token)).json()) as { confirmationId: string };
    const response = await place(owner.token, { confirmationId: previewBody.confirmationId });
    const order = ((await response.json()) as { order: { id: string } }).order;
    expect(
      (await request(other.token, `/api/orders/${order.id}/cancel`, { method: 'POST', body: {} }))
        .status,
    ).toBe(404);
    const cancelled = await request(owner.token, `/api/orders/${order.id}/cancel`, {
      method: 'POST',
      body: {},
    });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { order: { status: string } }).order.status).toBe(
      'CANCELLED',
    );
  }, 30_000);
});
