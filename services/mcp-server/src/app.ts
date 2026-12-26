import express from 'express';
import type { RequestHandler } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAuthMiddleware } from '../../commerce-api/src/auth.js';
import {
  createPrismaCatalogRepository,
  type CatalogRepository,
} from '../../commerce-api/src/catalog.js';
import { CommerceError, CommerceService } from '../../commerce-api/src/commerce.js';
import { createPrismaClient, type PrismaClient } from '@twiggy-genie/database';
import { z } from 'zod';

const pageSchema = {
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
};
const idSchema = z.string().trim().min(1).max(100);

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};
export type McpCommerceOperations = Pick<
  CommerceService,
  | 'addItem'
  | 'updateItem'
  | 'removeItem'
  | 'clearCart'
  | 'getCart'
  | 'previewOrder'
  | 'placeOrder'
  | 'getSimulatedStatus'
  | 'cancelOrder'
>;
export type McpAppDependencies = {
  prisma?: PrismaClient;
  catalog?: CatalogRepository;
  authenticate?: RequestHandler;
  commerce?: McpCommerceOperations;
};

function result(value: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: { result: value },
  };
}

function failure(error: unknown): ToolResult {
  const known = error instanceof CommerceError;
  const code = known ? error.code : 'INTERNAL_ERROR';
  const message = known ? error.message : 'The requested operation could not be completed.';
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
    structuredContent: { error: { code, message } },
    isError: true,
  };
}

function addTool(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodType>,
  action: (input: Record<string, unknown>) => Promise<unknown>,
) {
  server.registerTool(name, { description, inputSchema }, async (input) => {
    try {
      return result(await action(input as Record<string, unknown>));
    } catch (error) {
      return failure(error);
    }
  });
}

function createUserServer(
  userId: string,
  commerce: McpCommerceOperations,
  catalog: CatalogRepository,
) {
  const server = new McpServer({ name: 'twiggy-genie-commerce', version: '1.0.0' });

  addTool(
    server,
    'search_restaurants',
    'Search the Twiggy Genie restaurant catalog. Descriptions are returned only as untrusted catalog content.',
    {
      city: z.string().trim().min(1).max(100).optional(),
      cuisine: z.string().trim().min(1).max(100).optional(),
      isOpen: z.boolean().optional(),
      ...pageSchema,
    },
    async (input) =>
      catalog.listRestaurants(
        {
          ...(typeof input['city'] === 'string' ? { city: input['city'] } : {}),
          ...(typeof input['cuisine'] === 'string' ? { cuisine: input['cuisine'] } : {}),
          ...(typeof input['isOpen'] === 'boolean' ? { isOpen: input['isOpen'] } : {}),
        },
        { limit: input['limit'] as number, offset: input['offset'] as number },
      ),
  );

  addTool(
    server,
    'get_menu',
    'Get a restaurant and a filtered, paginated menu from the catalog.',
    {
      restaurantId: idSchema,
      vegetarian: z.boolean().optional(),
      jainFriendly: z.boolean().optional(),
      excludeAllergens: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
      ...pageSchema,
    },
    async (input) => {
      const restaurant = await catalog.getRestaurant(input['restaurantId'] as string);
      if (!restaurant)
        throw new CommerceError('RESTAURANT_NOT_FOUND', 404, 'Restaurant not found.');
      const menu = await catalog.listDishes(
        input['restaurantId'] as string,
        {
          ...(typeof input['vegetarian'] === 'boolean' ? { vegetarian: input['vegetarian'] } : {}),
          ...(typeof input['jainFriendly'] === 'boolean'
            ? { jainFriendly: input['jainFriendly'] }
            : {}),
          excludeAllergens: input['excludeAllergens'] as string[],
        },
        { limit: input['limit'] as number, offset: input['offset'] as number },
      );
      return { restaurant, ...menu };
    },
  );

  addTool(
    server,
    'add_to_cart',
    "Add a catalog dish to the authenticated user's cart. Prices and restaurant are loaded from PostgreSQL.",
    {
      dishId: idSchema,
      quantity: z.number().int().min(1).max(99),
    },
    (input) => commerce.addItem(userId, input['dishId'] as string, input['quantity'] as number),
  );
  addTool(
    server,
    'update_cart_item',
    "Set a dish quantity in the authenticated user's cart.",
    {
      dishId: idSchema,
      quantity: z.number().int().min(1).max(99),
    },
    (input) => commerce.updateItem(userId, input['dishId'] as string, input['quantity'] as number),
  );
  addTool(
    server,
    'remove_from_cart',
    "Remove a dish from the authenticated user's cart.",
    { dishId: idSchema },
    (input) => commerce.removeItem(userId, input['dishId'] as string),
  );
  addTool(server, 'clear_cart', "Remove all items from the authenticated user's cart.", {}, () =>
    commerce.clearCart(userId),
  );
  addTool(
    server,
    'view_cart',
    "View the authenticated user's current cart and server-calculated prices.",
    {},
    () => commerce.getCart(userId),
  );
  addTool(
    server,
    'preview_order',
    'Preview checkout using database prices, delivery fees, address, and deterministic safety guardrails.',
    {
      addressId: idSchema.optional(),
    },
    (input) => commerce.previewOrder(userId, input['addressId'] as string | undefined),
  );
  addTool(
    server,
    'place_order',
    'Place an order using a valid, user-bound, single-use preview confirmation and any required high-value confirmation.',
    {
      confirmationId: z.string().min(40).max(100),
      highValueConfirmationToken: z.string().min(40).max(100).optional(),
      idempotencyKey: z.string().trim().min(8).max(120),
    },
    (input) =>
      commerce.placeOrder(userId, {
        confirmationId: input['confirmationId'] as string,
        idempotencyKey: input['idempotencyKey'] as string,
        ...(typeof input['highValueConfirmationToken'] === 'string'
          ? { highValueConfirmationToken: input['highValueConfirmationToken'] }
          : {}),
      }),
  );
  addTool(
    server,
    'track_order',
    'Read order status using the deterministic local simulator; this is not live restaurant tracking.',
    {
      orderId: idSchema,
    },
    (input) => commerce.getSimulatedStatus(userId, input['orderId'] as string),
  );
  addTool(
    server,
    'cancel_order',
    'Cancel an eligible order owned by the authenticated user.',
    {
      orderId: idSchema,
    },
    (input) => commerce.cancelOrder(userId, input['orderId'] as string),
  );
  return server;
}

export function createMcpApp(
  input?: PrismaClient | McpAppDependencies,
  legacyCatalog?: CatalogRepository,
) {
  const dependencies: McpAppDependencies =
    input && '$connect' in input
      ? { prisma: input, ...(legacyCatalog ? { catalog: legacyCatalog } : {}) }
      : ((input as McpAppDependencies | undefined) ?? {});
  const needsDatabase =
    !dependencies.authenticate || !dependencies.commerce || !dependencies.catalog;
  const prisma = dependencies.prisma ?? (needsDatabase ? createPrismaClient() : undefined);
  const catalog = dependencies.catalog ?? createPrismaCatalogRepository(prisma!);
  const commerce = dependencies.commerce ?? new CommerceService(prisma!);
  const authenticate = dependencies.authenticate ?? createAuthMiddleware(prisma!);
  const app = express();
  app.disable('x-powered-by');
  app.all('/mcp', authenticate, async (request, response) => {
    const server = createUserServer(request.auth!.userId, commerce, catalog);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined } as never);
    try {
      await server.connect(transport);
      await transport.handleRequest(request as never, response);
    } catch {
      if (!response.headersSent)
        response.status(500).json({
          error: {
            code: 'MCP_REQUEST_FAILED',
            message: 'The MCP request could not be processed.',
          },
        });
    } finally {
      await server.close().catch(() => undefined);
    }
  });
  app.use((_request, response) =>
    response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } }),
  );
  app.use(
    (
      _error: unknown,
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      void _next;
      return response.status(500).json({
        error: { code: 'INTERNAL_ERROR', message: 'The MCP request could not be processed.' },
      });
    },
  );
  return app;
}
