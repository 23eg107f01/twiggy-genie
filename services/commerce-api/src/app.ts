import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import pino from 'pino';
import { z } from 'zod';
import { evaluateCartSafety, redactSecrets } from '@twiggy-genie/guardrails';
import { createPrismaCatalogRepository, type CatalogRepository } from './catalog.js';
import { createAuthMiddleware, createAuthRouter } from './auth.js';
import { createCommerceRouter } from './commerce-router.js';
import { createPrismaClient, type PrismaClient } from '@twiggy-genie/database';

const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

const restaurantQuerySchema = pageSchema.extend({
  city: z.string().trim().min(1).max(100).optional(),
  cuisine: z.string().trim().min(1).max(100).optional(),
  isOpen: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
});

const dishQuerySchema = pageSchema.extend({
  vegetarian: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
  jainFriendly: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => (value === undefined ? undefined : value === 'true')),
  excludeAllergens: z
    .string()
    .max(300)
    .optional()
    .transform((value) =>
      value
        ? value
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : [],
    ),
});

const cartCheckSchema = z.object({
  items: z.array(z.object({ dishId: z.string().trim().min(1).max(100), quantity: z.number().int().min(1).max(99) }).strict()).min(1).max(100)
    .refine((items) => new Set(items.map((item) => item.dishId)).size === items.length, 'Each dishId may appear only once.'),
  confirmationToken: z.string().min(40).max(100).optional(),
}).strict();

function hashConfirmationToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function hashCart(items: readonly { dishId: string; quantity: number }[]) {
  const canonical = [...items].sort((left, right) => left.dishId.localeCompare(right.dishId));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const logger = pino({ level: process.env['LOG_LEVEL'] ?? 'info' });

export function createCommerceApp(
  repository: CatalogRepository = createPrismaCatalogRepository(),
  prisma: PrismaClient = createPrismaClient(),
) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use(createAuthRouter(prisma));
  app.use(createCommerceRouter(prisma));

  app.post('/api/guardrails/cart-check', createAuthMiddleware(prisma), async (request, response) => {
    const parsed = cartCheckSchema.safeParse(request.body);
    if (!parsed.success) {
      return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The cart check payload is invalid.' } });
    }
    const profile = await prisma.userProfile.findUnique({
      where: { userId: request.auth!.userId },
      select: { diet: true, allergens: true, defaultBudgetCents: true },
    });
    const dishes = await prisma.dish.findMany({
      where: { id: { in: parsed.data.items.map((item) => item.dishId) } },
      select: {
        id: true,
        name: true,
        vegType: true,
        isVegetarian: true,
        isJainFriendly: true,
        allergens: true,
        priceCents: true,
        sourceAttributes: true,
      },
    });
    const byId = new Map(dishes.map((dish) => [dish.id, dish]));
    const missing = parsed.data.items.filter((item) => !byId.has(item.dishId)).map((item) => item.dishId);
    if (missing.length > 0) {
      return response.status(404).json({
        allowed: false,
        totalCents: null,
        requiresConfirmation: false,
        rejections: missing.map((dishId) => ({ code: 'DISH_NOT_FOUND', dishId, message: 'The dish is not available in the server catalog.' })),
      });
    }
    const canonicalCartHash = hashCart(parsed.data.items);
    let confirmationId: string | undefined;
    let confirmedTotalCents: number | undefined;
    if (parsed.data.confirmationToken) {
      const confirmation = await prisma.safetyConfirmation.findUnique({
        where: { tokenHash: hashConfirmationToken(parsed.data.confirmationToken) },
      });
      if (!confirmation || confirmation.userId !== request.auth!.userId || confirmation.usedAt || confirmation.expiresAt.getTime() <= Date.now()) {
        return response.status(409).json({
          allowed: false,
          totalCents: null,
          requiresConfirmation: false,
          rejections: [{ code: 'CONFIRMATION_INVALID', message: 'The confirmation is expired, already used, or unavailable.' }],
        });
      }
      if (confirmation.cartHash !== canonicalCartHash) {
        return response.status(409).json({
          allowed: false,
          totalCents: null,
          requiresConfirmation: false,
          rejections: [{ code: 'CONFIRMATION_MISMATCH', message: 'The cart changed after confirmation was requested.' }],
        });
      }
      confirmationId = confirmation.id;
      confirmedTotalCents = confirmation.totalCents;
    }
    const result = evaluateCartSafety(
      parsed.data.items.map(({ dishId, quantity }) => {
        const dish = byId.get(dishId)!;
        const source = typeof dish.sourceAttributes === 'object' && dish.sourceAttributes !== null && !Array.isArray(dish.sourceAttributes)
          ? dish.sourceAttributes as Record<string, unknown>
          : {};
        return {
          quantity,
          dish: {
            id: dish.id,
            name: dish.name,
            vegType: dish.vegType,
            isVegetarian: dish.isVegetarian,
            isJainFriendly: dish.isJainFriendly,
            allergens: dish.allergens,
            allergenMetadataKnown: Object.hasOwn(source, 'allergens') && Array.isArray(source['allergens']),
            ...(Array.isArray(source['ingredients']) ? { ingredients: source['ingredients'].filter((item): item is string => typeof item === 'string') } : {}),
            ingredientMetadataKnown: Array.isArray(source['ingredients']),
            priceCents: dish.priceCents,
          },
        };
      }),
      {
        diet: profile?.diet ?? null,
        allergens: profile?.allergens ?? [],
        defaultBudgetCents: profile?.defaultBudgetCents ?? null,
      },
    );
    if (!confirmationId && result.requiresConfirmation && result.rejections.every((item) => item.code === 'CONFIRMATION_REQUIRED')) {
      const confirmationToken = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      await prisma.safetyConfirmation.create({
        data: {
          userId: request.auth!.userId,
          tokenHash: hashConfirmationToken(confirmationToken),
          cartHash: canonicalCartHash,
          totalCents: result.totalCents,
          expiresAt,
        },
      });
      return response.status(422).json({
        ...result,
        confirmation: {
          token: confirmationToken,
          expiresAt,
          message: 'Review this server-calculated total and submit the confirmation token in a separate request to continue.',
        },
      });
    }
    if (confirmationId) {
      if (confirmedTotalCents !== result.totalCents) {
        return response.status(409).json({
          allowed: false,
          totalCents: result.totalCents,
          requiresConfirmation: result.totalCents > 200_000,
          rejections: [{ code: 'CONFIRMATION_MISMATCH', message: 'The server-calculated total changed after confirmation was requested.' }],
        });
      }
      const consumed = await prisma.safetyConfirmation.updateMany({
        where: { id: confirmationId, userId: request.auth!.userId, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (consumed.count !== 1) {
        return response.status(409).json({
          allowed: false,
          totalCents: result.totalCents,
          requiresConfirmation: false,
          rejections: [{ code: 'CONFIRMATION_INVALID', message: 'The confirmation was already used or expired.' }],
        });
      }
      const rejections = result.rejections.filter((item) => item.code !== 'CONFIRMATION_REQUIRED');
      return response.status(rejections.length === 0 ? 200 : 422).json({
        ...result,
        allowed: rejections.length === 0,
        requiresConfirmation: false,
        rejections,
      });
    }
    return response.status(result.allowed ? 200 : 422).json(result);
  });

  app.get('/health', (_request, response) => response.json({ status: 'ok' }));

  app.get('/restaurants', async (request, response) => {
    const parsed = restaurantQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return response
        .status(400)
        .json({ error: { code: 'INVALID_QUERY', message: 'The restaurant filters are invalid.' } });
    }
    const { city, cuisine, isOpen, limit, offset } = parsed.data;
    const result = await repository.listRestaurants(
      {
        ...(city ? { city } : {}),
        ...(cuisine ? { cuisine } : {}),
        ...(isOpen !== undefined ? { isOpen } : {}),
      },
      { limit, offset },
    );
    return response.json({
      data: result.items,
      pagination: { limit, offset, total: result.total },
    });
  });

  app.get('/restaurants/:restaurantId', async (request, response) => {
    const restaurantId = request.params['restaurantId'];
    const restaurant = await repository.getRestaurant(restaurantId);
    if (!restaurant) {
      return response
        .status(404)
        .json({ error: { code: 'RESTAURANT_NOT_FOUND', message: 'Restaurant not found.' } });
    }
    return response.json({ data: restaurant });
  });

  app.get('/restaurants/:restaurantId/dishes', async (request, response) => {
    const restaurantId = request.params['restaurantId'];
    const parsed = dishQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return response
        .status(400)
        .json({ error: { code: 'INVALID_QUERY', message: 'The dish filters are invalid.' } });
    }
    const restaurant = await repository.getRestaurant(restaurantId);
    if (!restaurant) {
      return response
        .status(404)
        .json({ error: { code: 'RESTAURANT_NOT_FOUND', message: 'Restaurant not found.' } });
    }
    const { vegetarian, jainFriendly, excludeAllergens, limit, offset } = parsed.data;
    const result = await repository.listDishes(
      restaurantId,
      {
        ...(vegetarian !== undefined ? { vegetarian } : {}),
        ...(jainFriendly !== undefined ? { jainFriendly } : {}),
        excludeAllergens,
      },
      { limit, offset },
    );
    return response.json({
      data: result.items,
      pagination: { limit, offset, total: result.total },
    });
  });

  app.use((_request, response) =>
    response.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } }),
  );
  app.use(
    (
      error: unknown,
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      void _next;
      logger.error(
        redactSecrets({ error: error instanceof Error ? error.message : 'unknown error' }),
        'commerce API request failed',
      );
      return response.status(500).json({
        error: { code: 'INTERNAL_ERROR', message: 'The request could not be processed.' },
      });
    },
  );
  return app;
}
