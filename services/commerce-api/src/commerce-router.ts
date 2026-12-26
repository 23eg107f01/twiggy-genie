import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createAuthMiddleware } from './auth.js';
import { CommerceError, CommerceService } from './commerce.js';
import type { PrismaClient } from '@twiggy-genie/database';

const addItemSchema = z.object({ dishId: z.string().trim().min(1).max(100), quantity: z.number().int().min(1).max(99) }).strict();
const quantitySchema = z.object({ quantity: z.number().int().min(1).max(99) }).strict();
const previewSchema = z.object({ addressId: z.string().trim().min(1).max(100).optional() }).strict();
const placeSchema = z.object({
  confirmationId: z.string().min(40).max(100),
  highValueConfirmationToken: z.string().min(40).max(100).optional(),
  idempotencyKey: z.string().trim().min(8).max(120),
}).strict();
const orderPageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

function sendError(error: unknown, response: Response, next: NextFunction) {
  if (error instanceof CommerceError) {
    return response.status(error.status).json({ error: { code: error.code, message: error.message } });
  }
  return next(error);
}

export function createCommerceRouter(prisma: PrismaClient) {
  const router = Router();
  const service = new CommerceService(prisma);
  const auth = createAuthMiddleware(prisma);
  const handle = (action: (request: Request, response: Response) => Promise<unknown>) =>
    (request: Request, response: Response, next: NextFunction) => {
      void action(request, response).catch((error: unknown) => sendError(error, response, next));
    };

  router.get('/api/cart', auth, handle(async (request, response) => response.json({ cart: await service.getCart(request.auth!.userId) })));
  router.post('/api/cart/items', auth, handle(async (request, response) => {
    const parsed = addItemSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Dish ID and quantity are required.' } });
    const cart = await service.addItem(request.auth!.userId, parsed.data.dishId, parsed.data.quantity);
    return response.status(201).json({ cart });
  }));
  router.put('/api/cart/items/:dishId', auth, handle(async (request, response) => {
    const parsed = quantitySchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Quantity must be an integer from 1 to 99.' } });
    const dishId = z.string().min(1).safeParse(request.params['dishId']);
    if (!dishId.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Dish ID is invalid.' } });
    const cart = await service.updateItem(request.auth!.userId, dishId.data, parsed.data.quantity);
    return response.json({ cart });
  }));
  router.delete('/api/cart/items/:dishId', auth, handle(async (request, response) => {
    const dishId = z.string().min(1).safeParse(request.params['dishId']);
    if (!dishId.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Dish ID is invalid.' } });
    const cart = await service.removeItem(request.auth!.userId, dishId.data);
    return response.json({ cart });
  }));
  router.delete('/api/cart', auth, handle(async (request, response) => {
    const cart = await service.clearCart(request.auth!.userId);
    return response.json({ cart });
  }));

  router.post('/api/orders/preview', auth, handle(async (request, response) => {
    const parsed = previewSchema.safeParse(request.body ?? {});
    if (!parsed.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Order preview request is invalid.' } });
    const preview = await service.previewOrder(request.auth!.userId, parsed.data.addressId);
    return response.status(preview.placeable ? 200 : 422).json(preview);
  }));
  router.post('/api/orders', auth, handle(async (request, response) => {
    const parsed = placeSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Order confirmation and idempotency key are required.' } });
    const order = await service.placeOrder(request.auth!.userId, {
      confirmationId: parsed.data.confirmationId,
      idempotencyKey: parsed.data.idempotencyKey,
      ...(parsed.data.highValueConfirmationToken ? { highValueConfirmationToken: parsed.data.highValueConfirmationToken } : {}),
    });
    return response.status(201).json({ order });
  }));
  router.get('/api/orders', auth, handle(async (request, response) => {
    const parsed = orderPageSchema.safeParse(request.query);
    if (!parsed.success) return response.status(400).json({ error: { code: 'INVALID_QUERY', message: 'Order pagination is invalid.' } });
    const result = await service.listOrders(request.auth!.userId, parsed.data.limit, parsed.data.offset);
    return response.json({ data: result.items, pagination: { limit: parsed.data.limit, offset: parsed.data.offset, total: result.total } });
  }));
  router.get('/api/orders/:orderId/status', auth, handle(async (request, response) => {
    const orderId = z.string().min(1).safeParse(request.params['orderId']);
    if (!orderId.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Order ID is invalid.' } });
    const result = await service.getSimulatedStatus(request.auth!.userId, orderId.data);
    return response.json(result);
  }));
  router.get('/api/orders/:orderId', auth, handle(async (request, response) => {
    const orderId = z.string().min(1).safeParse(request.params['orderId']);
    if (!orderId.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Order ID is invalid.' } });
    return response.json({ order: await service.getOrder(request.auth!.userId, orderId.data) });
  }));
  router.post('/api/orders/:orderId/cancel', auth, handle(async (request, response) => {
    if (request.body && (typeof request.body !== 'object' || Object.keys(request.body).length !== 0)) {
      return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Cancellation does not accept request fields.' } });
    }
    const orderId = z.string().min(1).safeParse(request.params['orderId']);
    if (!orderId.success) return response.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Order ID is invalid.' } });
    const order = await service.cancelOrder(request.auth!.userId, orderId.data);
    return response.json({ order });
  }));
  return router;
}
