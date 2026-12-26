import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CatalogRepository } from '../services/commerce-api/src/catalog.js';
import { CommerceError } from '../services/commerce-api/src/commerce.js';
import { createMcpApp, type McpCommerceOperations } from '../services/mcp-server/src/app.js';

const userA = 'transport-test-user-a';
const userB = 'transport-test-user-b';
const tokenA = 'a'.repeat(43);
const tokenB = 'b'.repeat(43);
const invalidToken = 'i'.repeat(43);
const expiredToken = 'e'.repeat(43);
const restaurant = {
  id: 'R-TRANSPORT',
  name: 'Fixture Kitchen',
  description: null,
  cuisine: ['Indian'],
  city: 'Bengaluru',
  latitude: null,
  longitude: null,
  rating: 4.5,
  isOpen: true,
  openingTime: null,
  closingTime: null,
  priceBand: 2,
  dishCount: 1,
};
const dish = {
  id: 'D-TRANSPORT',
  restaurantId: restaurant.id,
  name: 'Paneer fixture',
  description: null,
  priceCents: 12_500,
  currency: 'INR',
  isVegetarian: true,
  vegType: 'veg' as const,
  isJainFriendly: true,
  spiceLevel: 1,
  allergens: [],
  preparationTimeMins: 15,
  rating: 4.2,
  isAvailable: true,
};

const commerceCalls: Array<{ operation: string; userId: string }> = [];
const commerce = Object.fromEntries(
  [
    'addItem',
    'updateItem',
    'removeItem',
    'clearCart',
    'getCart',
    'previewOrder',
    'placeOrder',
    'getSimulatedStatus',
    'cancelOrder',
  ].map((operation) => [
    operation,
    vi.fn(async (...args: unknown[]) => {
      commerceCalls.push({ operation, userId: String(args[0]) });
      if (operation === 'getCart') {
        return {
          id: 'cart-fixture',
          restaurant: { id: restaurant.id, name: restaurant.name },
          items: [
            { dishId: dish.id, name: dish.name, quantity: 1, unitPriceCents: dish.priceCents },
          ],
          subtotalCents: dish.priceCents,
        };
      }
      if (operation === 'previewOrder') {
        return {
          confirmationId: 'c'.repeat(43),
          items: [
            { dishId: dish.id, name: dish.name, quantity: 1, lineTotalCents: dish.priceCents },
          ],
          totalCents: dish.priceCents,
          placeable: true,
        };
      }
      if (operation === 'placeOrder') {
        const input = args[1] as { confirmationId: string };
        if (input.confirmationId !== 'c'.repeat(43)) {
          throw new CommerceError('CONFIRMATION_INVALID', 409, 'A valid preview is required.');
        }
        return { id: 'order-fixture', status: 'PLACED', totalCents: dish.priceCents };
      }
      if (operation === 'getSimulatedStatus') {
        return { orderId: 'order-fixture', status: 'PLACED', simulated: true, statusHistory: [] };
      }
      if (operation === 'cancelOrder') {
        return { id: 'order-fixture', status: 'CANCELLED' };
      }
      return { ok: true, operation };
    }),
  ]),
) as unknown as McpCommerceOperations;

const catalog: CatalogRepository = {
  listRestaurants: vi.fn(async () => ({ items: [restaurant], total: 1 })),
  getRestaurant: vi.fn(async (id) => (id === restaurant.id ? restaurant : null)),
  listDishes: vi.fn(async () => ({ items: [dish], total: 1 })),
};

const identities = new Map([
  [tokenA, userA],
  [tokenB, userB],
  [expiredToken, userB],
]);
const authenticate: RequestHandler = (request, response, next) => {
  const token = request.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{40,100})$/)?.[1];
  const userId = token ? identities.get(token) : undefined;
  if (!userId || token === expiredToken) {
    response
      .status(401)
      .json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication is required.' } });
    return;
  }
  request.auth = { userId, sessionId: `session-${userId}`, tokenHash: `hash-${userId}` };
  next();
};

const app = createMcpApp({ authenticate, catalog, commerce });
let server: ReturnType<typeof app.listen> | null = null;
let endpoint = '';

async function clientFor(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'twiggy-genie-mcp-transport-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

function payload(result: { structuredContent?: Record<string, unknown> }) {
  return result.structuredContent?.['result'];
}

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(async () => {
  if (server) {
    server.close();
    await once(server, 'close');
  }
});

describe('MCP Streamable HTTP transport with official SDK client', () => {
  it('rejects missing, invalid, and expired bearer tokens before MCP dispatch', async () => {
    expect((await fetch(endpoint)).status).toBe(401);
    expect(
      (await fetch(endpoint, { headers: { authorization: `Bearer ${invalidToken}` } })).status,
    ).toBe(401);
    expect(
      (await fetch(endpoint, { headers: { authorization: `Bearer ${expiredToken}` } })).status,
    ).toBe(401);
  });

  it('discovers all required tools and publishes their input schemas', async () => {
    const { client, transport } = await clientFor(tokenA);
    try {
      const listed = await client.listTools();
      const schemas = new Map(listed.tools.map((tool) => [tool.name, tool.inputSchema]));
      const expected: Record<string, { required: string[]; properties: Record<string, string> }> = {
        search_restaurants: {
          required: [],
          properties: {
            city: 'string',
            cuisine: 'string',
            isOpen: 'boolean',
            limit: 'integer',
            offset: 'integer',
          },
        },
        get_menu: {
          required: ['restaurantId'],
          properties: {
            restaurantId: 'string',
            vegetarian: 'boolean',
            jainFriendly: 'boolean',
            excludeAllergens: 'array',
            limit: 'integer',
            offset: 'integer',
          },
        },
        add_to_cart: {
          required: ['dishId', 'quantity'],
          properties: { dishId: 'string', quantity: 'integer' },
        },
        view_cart: { required: [], properties: [] },
        preview_order: { required: [], properties: { addressId: 'string' } },
        place_order: {
          required: ['confirmationId', 'idempotencyKey'],
          properties: {
            confirmationId: 'string',
            highValueConfirmationToken: 'string',
            idempotencyKey: 'string',
          },
        },
        track_order: { required: ['orderId'], properties: { orderId: 'string' } },
        cancel_order: { required: ['orderId'], properties: { orderId: 'string' } },
      };

      expect([...schemas.keys()]).toEqual(expect.arrayContaining(Object.keys(expected)));
      for (const [name, shape] of Object.entries(expected)) {
        const schema = schemas.get(name);
        expect(schema?.type).toBe('object');
        const properties = schema?.properties ?? {};
        expect(Object.keys(properties).sort()).toEqual(Object.keys(shape.properties).sort());
        for (const [property, type] of Object.entries(shape.properties)) {
          expect(properties[property]).toMatchObject({ type });
        }
        expect([...(schema?.required ?? [])].sort()).toEqual([...shape.required].sort());
      }
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('invokes all eight tools through MCP and returns structured success/error results', async () => {
    commerceCalls.length = 0;
    const { client, transport } = await clientFor(tokenA);
    try {
      const cases = [
        ['search_restaurants', { city: 'Bengaluru' }],
        ['get_menu', { restaurantId: restaurant.id, vegetarian: true }],
        ['add_to_cart', { dishId: dish.id, quantity: 1 }],
        ['view_cart', {}],
        ['preview_order', {}],
        [
          'place_order',
          { confirmationId: 'c'.repeat(43), idempotencyKey: 'transport-idempotency' },
        ],
        ['track_order', { orderId: 'order-fixture' }],
        ['cancel_order', { orderId: 'order-fixture' }],
      ] as const;

      for (const [name, args] of cases) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toHaveProperty('result');
      }
      expect(payload(await client.callTool({ name: 'view_cart', arguments: {} }))).toMatchObject({
        subtotalCents: dish.priceCents,
      });
      const missingRestaurant = await client.callTool({
        name: 'get_menu',
        arguments: { restaurantId: 'R-MISSING' },
      });
      expect(missingRestaurant.isError).toBe(true);
      expect(missingRestaurant.structuredContent).toMatchObject({
        error: { code: 'RESTAURANT_NOT_FOUND' },
      });
      const failed = await client.callTool({
        name: 'place_order',
        arguments: { confirmationId: 'x'.repeat(43), idempotencyKey: 'transport-idempotency' },
      });
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({
        error: { code: 'CONFIRMATION_INVALID', message: 'A valid preview is required.' },
      });

      const commerceTools = new Set([
        'addItem',
        'updateItem',
        'removeItem',
        'clearCart',
        'getCart',
        'previewOrder',
        'placeOrder',
        'getSimulatedStatus',
        'cancelOrder',
      ]);
      expect(commerceCalls.length).toBeGreaterThanOrEqual(7);
      expect(
        commerceCalls.every((call) => commerceTools.has(call.operation) && call.userId === userA),
      ).toBe(true);
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('dispatches each user-bound cart/order operation with the authenticated user identity', async () => {
    commerceCalls.length = 0;
    const owner = await clientFor(tokenA);
    const other = await clientFor(tokenB);
    try {
      await owner.client.callTool({
        name: 'add_to_cart',
        arguments: { dishId: dish.id, quantity: 2 },
      });
      await other.client.callTool({ name: 'view_cart', arguments: {} });
      await other.client.callTool({ name: 'track_order', arguments: { orderId: 'order-fixture' } });
      await other.client.callTool({
        name: 'cancel_order',
        arguments: { orderId: 'order-fixture' },
      });

      expect(commerceCalls).toEqual([
        { operation: 'addItem', userId: userA },
        { operation: 'getCart', userId: userB },
        { operation: 'getSimulatedStatus', userId: userB },
        { operation: 'cancelOrder', userId: userB },
      ]);
    } finally {
      await owner.client.close();
      await owner.transport.close();
      await other.client.close();
      await other.transport.close();
    }
  });
});
