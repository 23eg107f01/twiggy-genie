import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../packages/database/src/index.js';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';
import { createMcpApp } from '../services/mcp-server/src/app.js';

const databaseUrl = getTestDatabaseUrl();
const integration = describe.skipIf(!databaseUrl);
const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
const prefix = `mcp-${Date.now()}-`;
const app = prisma ? createMcpApp(prisma) : null;
let server: ReturnType<NonNullable<typeof app>['listen']> | null = null;
let baseUrl = '';
let restaurantId = '';
let dishId = '';

async function account() {
  const token = randomBytes(32).toString('base64url');
  const user = await prisma!.user.create({
    data: {
      email: `${prefix}${Math.random().toString(36).slice(2)}@test.invalid`,
      profile: { create: { diet: 'nonveg' } },
    },
  });
  await prisma!.authSession.create({
    data: {
      userId: user.id,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  return { userId: user.id, token };
}

async function mcpClient(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'twiggy-mcp-integration-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function deliveryAddress(userId: string) {
  const address = await prisma!.address.create({
    data: {
      userId,
      line1: '10 Test Road',
      city: 'Bengaluru',
      countryCode: 'IN',
    },
  });
  await prisma!.userProfile.update({
    where: { userId },
    data: { deliveryAddressId: address.id },
  });
  return address.id;
}

integration('remote MCP Streamable HTTP server', () => {
  beforeAll(async () => {
    await prisma!.$connect();
    restaurantId = `${prefix}restaurant`;
    dishId = `${prefix}dish`;
    await prisma!.restaurant.create({
      data: {
        id: restaurantId,
        name: 'MCP Fixture Restaurant',
        cuisine: ['test'],
        city: 'Bengaluru',
        isOpen: true,
        deliveryFeeCents: 0,
      },
    });
    await prisma!.dish.create({
      data: {
        id: dishId,
        restaurantId,
        name: 'MCP Fixture Dish',
        priceCents: 12500,
        isVegetarian: true,
        vegType: 'veg',
        isJainFriendly: true,
        allergens: [],
        isAvailable: true,
        sourceAttributes: { allergens: [], ingredients: [] },
      },
    });
    server = app!.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }, 30_000);

  afterAll(async () => {
    if (server) {
      server.close();
      await once(server, 'close');
    }
    await prisma!.user.deleteMany({ where: { email: { startsWith: prefix } } });
    await prisma!.restaurant.deleteMany({ where: { id: restaurantId } });
    await prisma!.$disconnect();
  });

  it('rejects missing, invalid, and expired bearer tokens before MCP dispatch', async () => {
    expect((await fetch(baseUrl)).status).toBe(401);
    expect(
      (await fetch(baseUrl, { headers: { authorization: `Bearer ${'x'.repeat(43)}` } })).status,
    ).toBe(401);
    const expired = await account();
    const tokenHash = createHash('sha256').update(expired.token).digest('hex');
    await prisma!.authSession.update({
      where: { tokenHash },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    expect(
      (await fetch(baseUrl, { headers: { authorization: `Bearer ${expired.token}` } })).status,
    ).toBe(401);
  });

  it('serves registered tools through the official Streamable HTTP client', async () => {
    const owner = await account();
    const { client, transport } = await mcpClient(owner.token);
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'search_restaurants',
          'get_menu',
          'add_to_cart',
          'view_cart',
          'preview_order',
          'place_order',
          'track_order',
          'cancel_order',
          'update_cart_item',
          'remove_from_cart',
          'clear_cart',
        ]),
      );
      const found = await client.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Bengaluru', limit: 2, offset: 0 },
      });
      expect(found.isError).not.toBe(true);
      expect(found.content).toHaveLength(1);
      const added = await client.callTool({
        name: 'add_to_cart',
        arguments: { dishId, quantity: 2 },
      });
      expect(added.isError).not.toBe(true);
      const cart = await client.callTool({ name: 'view_cart', arguments: {} });
      expect(cart.isError).not.toBe(true);
      expect(JSON.stringify(cart)).toContain(dishId);
    } finally {
      await client.close();
      await transport.close();
    }
  }, 30_000);

  it('binds every tool call to the bearer session user', async () => {
    const owner = await account();
    const other = await account();
    const first = await mcpClient(owner.token);
    const second = await mcpClient(other.token);
    try {
      await first.client.callTool({ name: 'add_to_cart', arguments: { dishId, quantity: 1 } });
      const otherCart = await second.client.callTool({ name: 'view_cart', arguments: {} });
      expect(JSON.stringify(otherCart)).not.toContain(dishId);
      const tokenHash = createHash('sha256').update(other.token).digest('hex');
      await prisma!.authSession.update({ where: { tokenHash }, data: { revokedAt: new Date() } });
      await expect(second.client.callTool({ name: 'view_cart', arguments: {} })).rejects.toThrow();
    } finally {
      await first.client.close();
      await first.transport.close();
      await second.client.close().catch(() => undefined);
      await second.transport.close().catch(() => undefined);
    }
  }, 30_000);

  it('enforces preview ownership, expiry, replay prevention, and order ownership through MCP', async () => {
    const owner = await account();
    const other = await account();
    await deliveryAddress(owner.userId);
    const ownerClient = await mcpClient(owner.token);
    const otherClient = await mcpClient(other.token);

    try {
      const added = await ownerClient.client.callTool({
        name: 'add_to_cart',
        arguments: { dishId, quantity: 1 },
      });
      expect(added.isError).not.toBe(true);

      const wrongUserPreview = await ownerClient.client.callTool({
        name: 'preview_order',
        arguments: {},
      });
      expect(wrongUserPreview.isError, JSON.stringify(wrongUserPreview.structuredContent)).not.toBe(
        true,
      );
      const wrongUserConfirmation = (
        wrongUserPreview.structuredContent?.['result'] as { confirmationId: string }
      ).confirmationId;
      const wrongUserPlacement = await otherClient.client.callTool({
        name: 'place_order',
        arguments: {
          confirmationId: wrongUserConfirmation,
          idempotencyKey: `mcp-wrong-user-${Date.now()}`,
        },
      });
      expect(wrongUserPlacement.isError).toBe(true);
      expect(wrongUserPlacement.structuredContent).toMatchObject({
        error: { code: 'CONFIRMATION_INVALID' },
      });

      const expiringPreview = await ownerClient.client.callTool({
        name: 'preview_order',
        arguments: {},
      });
      const expiringConfirmation = (
        expiringPreview.structuredContent?.['result'] as { confirmationId: string }
      ).confirmationId;
      await prisma!.checkoutConfirmation.update({
        where: {
          tokenHash: createHash('sha256').update(expiringConfirmation).digest('hex'),
        },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      const expiredPlacement = await ownerClient.client.callTool({
        name: 'place_order',
        arguments: {
          confirmationId: expiringConfirmation,
          idempotencyKey: `mcp-expired-${Date.now()}`,
        },
      });
      expect(expiredPlacement.isError).toBe(true);
      expect(expiredPlacement.structuredContent).toMatchObject({
        error: { code: 'CONFIRMATION_INVALID' },
      });

      const validPreview = await ownerClient.client.callTool({
        name: 'preview_order',
        arguments: {},
      });
      const confirmationId = (
        validPreview.structuredContent?.['result'] as { confirmationId: string }
      ).confirmationId;
      const placed = await ownerClient.client.callTool({
        name: 'place_order',
        arguments: {
          confirmationId,
          idempotencyKey: `mcp-order-${Date.now()}`,
        },
      });
      expect(placed.isError, JSON.stringify(placed.structuredContent)).not.toBe(true);
      const order = placed.structuredContent?.['result'] as { id: string; status: string };
      expect(order).toMatchObject({ status: 'PLACED' });

      const replay = await ownerClient.client.callTool({
        name: 'place_order',
        arguments: {
          confirmationId,
          idempotencyKey: `mcp-replay-${Date.now()}`,
        },
      });
      expect(replay.isError).toBe(true);
      expect(replay.structuredContent).toMatchObject({
        error: { code: 'CONFIRMATION_INVALID' },
      });

      const foreignTrack = await otherClient.client.callTool({
        name: 'track_order',
        arguments: { orderId: order.id },
      });
      expect(foreignTrack.isError).toBe(true);
      expect(foreignTrack.structuredContent).toMatchObject({
        error: { code: 'ORDER_NOT_FOUND' },
      });
      const foreignCancel = await otherClient.client.callTool({
        name: 'cancel_order',
        arguments: { orderId: order.id },
      });
      expect(foreignCancel.isError).toBe(true);
      expect(foreignCancel.structuredContent).toMatchObject({
        error: { code: 'ORDER_NOT_FOUND' },
      });

      const tracked = await ownerClient.client.callTool({
        name: 'track_order',
        arguments: { orderId: order.id },
      });
      expect(tracked.isError).not.toBe(true);
      expect(tracked.structuredContent?.['result']).toMatchObject({
        orderId: order.id,
        status: 'PLACED',
        simulated: true,
      });
      const cancelled = await ownerClient.client.callTool({
        name: 'cancel_order',
        arguments: { orderId: order.id },
      });
      expect(cancelled.isError).not.toBe(true);
      expect(cancelled.structuredContent?.['result']).toMatchObject({
        id: order.id,
        status: 'CANCELLED',
      });
    } finally {
      await ownerClient.client.close();
      await ownerClient.transport.close();
      await otherClient.client.close();
      await otherClient.transport.close();
    }
  }, 60_000);
});
