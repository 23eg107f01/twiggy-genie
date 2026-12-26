import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { createPrismaClient, type PrismaClient } from '@twiggy-genie/database';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const emailSchema = z.email().trim().toLowerCase().max(254);
const passwordSchema = z.string().min(12).max(128);
const signupSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().trim().min(1).max(120).optional(),
}).strict();
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) }).strict();
const addressSchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().trim().max(80).nullable().optional(),
  line1: z.string().trim().min(1).max(200).optional(),
  line2: z.string().trim().max(200).nullable().optional(),
  city: z.string().trim().min(1).max(100).optional(),
  region: z.string().trim().max(100).nullable().optional(),
  postalCode: z.string().trim().max(24).nullable().optional(),
  countryCode: z.string().trim().length(2).optional(),
}).strict().refine((value) => value.id || (value.line1 && value.city), {
  message: 'A new address requires line1 and city.',
});
const profileSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  email: emailSchema.optional(),
  phone: z.string().trim().min(5).max(30).nullable().optional(),
  city: z.string().trim().min(1).max(100).nullable().optional(),
  diet: z.enum(['veg', 'nonveg', 'jain', 'eggetarian']).nullable().optional(),
  allergens: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
  defaultBudgetCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  deliveryAddress: addressSchema.optional(),
  currentPassword: z.string().min(1).max(128).optional(),
  newPassword: passwordSchema.optional(),
}).strict().refine((value) => Boolean(value.currentPassword) === Boolean(value.newPassword), {
  message: 'currentPassword and newPassword must be provided together.',
  path: ['newPassword'],
});

type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  phone: string | null;
  profile: {
    diet: 'veg' | 'nonveg' | 'jain' | 'eggetarian' | null;
    allergens: string[];
    city: string | null;
    defaultBudgetCents: number | null;
    deliveryAddress: {
      id: string;
      label: string | null;
      line1: string;
      line2: string | null;
      city: string;
      region: string | null;
      postalCode: string | null;
      countryCode: string;
    } | null;
  } | null;
};

declare global {
  interface ExpressRequestAuth {
    userId: string;
    sessionId: string;
    tokenHash: string;
  }
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: ExpressRequestAuth;
  }
}

const userInclude = {
  profile: { include: { deliveryAddress: true } },
} as const;

function publicUser(user: SessionUser) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    profile: user.profile,
  };
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function invalid(response: Response, message = 'The request is invalid.') {
  return response.status(400).json({ error: { code: 'INVALID_REQUEST', message } });
}

function handleKnownError(error: unknown, response: Response) {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
    return response.status(409).json({ error: { code: 'ACCOUNT_EXISTS', message: 'An account with this email already exists.' } });
  }
  throw error;
}

async function issueSession(prisma: PrismaClient, userId: string) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const session = await prisma.authSession.create({
    data: { userId, tokenHash: hashToken(token), expiresAt },
  });
  return { token, expiresAt, sessionId: session.id };
}

export function createAuthMiddleware(prisma: PrismaClient) {
  return async (request: Request, response: Response, next: NextFunction) => {
    const authorization = request.get('authorization');
    const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{40,100})$/);
    if (!match) return response.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication is required.' } });
    const tokenHash = hashToken(match[1]!);
    const session = await prisma.authSession.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true } } },
    });
    if (!session || session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
      return response.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'The token is invalid or expired.' } });
    }
    request.auth = { userId: session.userId, sessionId: session.id, tokenHash };
    return next();
  };
}

export function createAuthRouter(prisma: PrismaClient = createPrismaClient()) {
  const router = Router();
  const authenticate = createAuthMiddleware(prisma);
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many login attempts. Try again later.' } },
  });

  router.post('/api/auth/signup', async (request, response) => {
    const parsed = signupSchema.safeParse(request.body);
    if (!parsed.success) return invalid(response);
    try {
      const data = parsed.data;
      const passwordHash = await bcrypt.hash(data.password, 12);
      const user = await prisma.user.create({
        data: {
          email: data.email,
          passwordHash,
          ...(data.name ? { name: data.name } : {}),
          profile: { create: {} },
        },
        include: userInclude,
      });
      const session = await issueSession(prisma, user.id);
      return response.status(201).json({ token: session.token, tokenType: 'Bearer', expiresAt: session.expiresAt, user: publicUser(user) });
    } catch (error) {
      return handleKnownError(error, response);
    }
  });

  const login = async (request: Request, response: Response) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return invalid(response);
    const user = await prisma.user.findUnique({ where: { email: parsed.data.email }, include: userInclude });
    const valid = user?.passwordHash ? await bcrypt.compare(parsed.data.password, user.passwordHash) : false;
    if (!user || !valid) return response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' } });
    const session = await issueSession(prisma, user.id);
    return response.json({ token: session.token, tokenType: 'Bearer', expiresAt: session.expiresAt, user: publicUser(user) });
  };
  router.post('/api/auth/login', loginLimiter, login);
  router.post('/api/eval/token', loginLimiter, login);

  router.post('/api/auth/logout', authenticate, async (request, response) => {
    await prisma.authSession.updateMany({
      where: { id: request.auth!.sessionId, userId: request.auth!.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return response.status(204).end();
  });

  router.get('/api/auth/me', authenticate, async (request, response) => {
    const user = await prisma.user.findUnique({ where: { id: request.auth!.userId }, include: userInclude });
    if (!user) return response.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'The account no longer exists.' } });
    return response.json({ user: publicUser(user) });
  });

  router.put('/api/profile', authenticate, async (request, response) => {
    const parsed = profileSchema.safeParse(request.body);
    if (!parsed.success) return invalid(response);
    const data = parsed.data;
    const userId = request.auth!.userId;
    try {
      if (data.currentPassword && data.newPassword) {
        const current = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
        if (!current?.passwordHash || !(await bcrypt.compare(data.currentPassword, current.passwordHash))) {
          return response.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect.' } });
        }
      }
      const user = await prisma.$transaction(async (tx) => {
        let deliveryAddressId: string | undefined;
        if (data.deliveryAddress) {
          const address = data.deliveryAddress;
          if (address.id) {
            const owned = await tx.address.findFirst({ where: { id: address.id, userId } });
            if (!owned) return null;
            await tx.address.update({
              where: { id: address.id },
              data: {
                ...(address.label !== undefined ? { label: address.label } : {}),
                ...(address.line1 !== undefined ? { line1: address.line1 } : {}),
                ...(address.line2 !== undefined ? { line2: address.line2 } : {}),
                ...(address.city !== undefined ? { city: address.city } : {}),
                ...(address.region !== undefined ? { region: address.region } : {}),
                ...(address.postalCode !== undefined ? { postalCode: address.postalCode } : {}),
                ...(address.countryCode !== undefined ? { countryCode: address.countryCode.toUpperCase() } : {}),
              },
            });
            deliveryAddressId = address.id;
          } else {
            const created = await tx.address.create({
              data: {
                userId,
                line1: address.line1!,
                city: address.city!,
                ...(address.label !== undefined ? { label: address.label } : {}),
                ...(address.line2 !== undefined ? { line2: address.line2 } : {}),
                ...(address.region !== undefined ? { region: address.region } : {}),
                ...(address.postalCode !== undefined ? { postalCode: address.postalCode } : {}),
                ...(address.countryCode ? { countryCode: address.countryCode.toUpperCase() } : {}),
              },
            });
            deliveryAddressId = created.id;
          }
        }
        await tx.user.update({
          where: { id: userId },
          data: {
            ...(data.name !== undefined ? { name: data.name } : {}),
            ...(data.email !== undefined ? { email: data.email } : {}),
            ...(data.phone !== undefined ? { phone: data.phone } : {}),
            ...(data.newPassword ? { passwordHash: await bcrypt.hash(data.newPassword, 12) } : {}),
          },
        });
        await tx.userProfile.upsert({
          where: { userId },
          create: {
            userId,
            ...(data.city !== undefined ? { city: data.city } : {}),
            ...(data.diet !== undefined ? { diet: data.diet } : {}),
            ...(data.allergens !== undefined ? { allergens: data.allergens } : {}),
            ...(data.defaultBudgetCents !== undefined ? { defaultBudgetCents: data.defaultBudgetCents } : {}),
            ...(deliveryAddressId ? { deliveryAddressId } : {}),
          },
          update: {
            ...(data.city !== undefined ? { city: data.city } : {}),
            ...(data.diet !== undefined ? { diet: data.diet } : {}),
            ...(data.allergens !== undefined ? { allergens: data.allergens } : {}),
            ...(data.defaultBudgetCents !== undefined ? { defaultBudgetCents: data.defaultBudgetCents } : {}),
            ...(deliveryAddressId ? { deliveryAddressId } : {}),
          },
        });
        return tx.user.findUnique({ where: { id: userId }, include: userInclude });
      });
      if (!user) return response.status(404).json({ error: { code: 'ADDRESS_NOT_FOUND', message: 'The delivery address is not available to this account.' } });
      if (data.newPassword) {
        await prisma.authSession.updateMany({
          where: { userId, id: { not: request.auth!.sessionId }, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      return response.json({ user: publicUser(user) });
    } catch (error) {
      return handleKnownError(error, response);
    }
  });
  return router;
}
