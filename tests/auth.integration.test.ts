import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient } from '../packages/database/src/index.js';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';
import { createCommerceApp } from '../services/commerce-api/src/app.js';
import { createPrismaCatalogRepository } from '../services/commerce-api/src/catalog.js';

const databaseUrl = getTestDatabaseUrl();
const integration = describe.skipIf(!databaseUrl);
const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const email = `auth-${suffix}@test.invalid`;
const password = 'Strong-twiggy-password-42';
const app = prisma ? createCommerceApp(createPrismaCatalogRepository(prisma), prisma) : null;

async function request(path: string, options: { method?: string; body?: unknown; token?: string } = {}) {
  const server = app!.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  try {
    return await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: options.method ?? 'GET',
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } finally {
    server.close();
    await once(server, 'close');
  }
}

integration('authentication and user profile API', () => {
  beforeAll(async () => {
    await prisma!.$connect();
  });

  afterAll(async () => {
    await prisma!.user.deleteMany({
      where: { OR: [{ email: { startsWith: `auth-${suffix}` } }, { email: { startsWith: `other-${suffix}` } }] },
    });
    await prisma!.$disconnect();
  });

  it('signs up, rejects duplicates and invalid passwords, and logs in', async () => {
    const signup = await request('/api/auth/signup', {
      method: 'POST',
      body: { email, password, name: 'Twiggy Tester' },
    });
    expect(signup.status).toBe(201);
    const signupBody = (await signup.json()) as { token: string; user: { email: string; name: string } };
    expect(signupBody.user).toMatchObject({ email, name: 'Twiggy Tester' });
    expect(signupBody.token).toHaveLength(43);
    const stored = await prisma!.user.findUniqueOrThrow({ where: { email }, select: { passwordHash: true } });
    expect(stored.passwordHash).not.toBe(password);
    expect(stored.passwordHash).toMatch(/^\$2[aby]\$/);

    const duplicate = await request('/api/auth/signup', { method: 'POST', body: { email, password } });
    expect(duplicate.status).toBe(409);
    const invalidPassword = await request('/api/auth/login', { method: 'POST', body: { email, password: 'incorrect-password' } });
    expect(invalidPassword.status).toBe(401);
    const login = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    expect(login.status).toBe(200);
  }, 30_000);

  it('returns authenticated profile, updates preferences, and blocks another user address', async () => {
    const owner = await prisma!.user.findUniqueOrThrow({ where: { email } });
    const signup = await request('/api/auth/signup', {
      method: 'POST', body: { email: `other-${suffix}@test.invalid`, password },
    });
    const other = (await signup.json()) as { user: { id: string }; token: string };
    const foreignAddress = await prisma!.address.create({
      data: { userId: other.user.id, line1: 'Private address', city: 'Pune' },
    });
    const login = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    const loginBody = (await login.json()) as { token: string };
    const me = await request('/api/auth/me', { token: loginBody.token });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { id: string } }).user.id).toBe(owner.id);

    const updated = await request('/api/profile', {
      method: 'PUT',
      token: loginBody.token,
      body: {
        name: 'Updated Tester',
        phone: '+919876543210',
        city: 'Bengaluru',
        diet: 'jain',
        allergens: ['peanut', 'dairy'],
        defaultBudgetCents: 125000,
        deliveryAddress: { line1: '12 MG Road', city: 'Bengaluru', label: 'Home' },
      },
    });
    expect(updated.status).toBe(200);
    const updatedBody = (await updated.json()) as { user: { profile: { diet: string; allergens: string[]; deliveryAddress: { city: string } } } };
    expect(updatedBody.user.profile).toMatchObject({ diet: 'jain', allergens: ['peanut', 'dairy'], deliveryAddress: { city: 'Bengaluru' } });

    const denied = await request('/api/profile', {
      method: 'PUT', token: loginBody.token,
      body: { deliveryAddress: { id: foreignAddress.id, city: 'Pune' } },
    });
    expect(denied.status).toBe(404);
    expect(await prisma!.address.findUniqueOrThrow({ where: { id: foreignAddress.id } })).toMatchObject({ city: 'Pune' });
    await prisma!.user.delete({ where: { id: other.user.id } });
  }, 30_000);

  it('supports evaluation token login and rejects invalid, expired, and logged-out tokens', async () => {
    const evaluation = await request('/api/eval/token', {
      method: 'POST', body: { email, password },
    });
    expect(evaluation.status).toBe(200);
    const body = (await evaluation.json()) as { token: string };
    expect((await request('/api/auth/me', { token: body.token })).status).toBe(200);
    expect((await request('/api/auth/me', { token: 'invalid-token-not-a-valid-bearer' })).status).toBe(401);

    const tokenHash = await prisma!.authSession.findFirstOrThrow({ where: { userId: (await prisma!.user.findUniqueOrThrow({ where: { email } })).id, revokedAt: null }, orderBy: { createdAt: 'desc' } });
    await prisma!.authSession.update({ where: { id: tokenHash.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const sessionToken = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    const sessionTokenBody = (await sessionToken.json()) as { token: string };
    const activeSession = await prisma!.authSession.findFirstOrThrow({ where: { userId: (await prisma!.user.findUniqueOrThrow({ where: { email } })).id, revokedAt: null }, orderBy: { createdAt: 'desc' } });
    await prisma!.authSession.update({ where: { id: activeSession.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await request('/api/auth/me', { token: sessionTokenBody.token })).status).toBe(401);

    const fresh = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    const freshBody = (await fresh.json()) as { token: string };
    expect((await request('/api/auth/logout', { method: 'POST', token: freshBody.token })).status).toBe(204);
    expect((await request('/api/auth/me', { token: freshBody.token })).status).toBe(401);
  }, 30_000);
});
