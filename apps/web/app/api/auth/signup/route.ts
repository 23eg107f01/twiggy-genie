import { z } from 'zod';
import { commerceApiBaseUrl } from '../../../../lib/genie';

export const dynamic = 'force-dynamic';
const bodySchema = z.object({ email: z.email().max(254), password: z.string().min(12).max(128), name: z.string().trim().min(1).max(120).optional() }).strict();

export async function POST(request: Request) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: { code: 'INVALID_REQUEST', message: 'Enter an email and a password of at least 12 characters.' } }, { status: 400 });
  try {
    const upstream = await fetch(`${commerceApiBaseUrl()}/api/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(parsed.data), cache: 'no-store' });
    const body = await upstream.json() as { token?: unknown; expiresAt?: unknown; user?: unknown; error?: unknown };
    if (!upstream.ok || typeof body.token !== 'string' || typeof body.expiresAt !== 'string') {
      return Response.json({ error: body.error ?? { code: 'SIGNUP_FAILED', message: 'Account creation failed.' } }, { status: upstream.status, headers: { 'cache-control': 'no-store' } });
    }
    const maxAge = Math.max(0, Math.floor((Date.parse(body.expiresAt) - Date.now()) / 1000));
    const response = Response.json({ user: body.user }, { status: 201, headers: { 'cache-control': 'no-store' } });
    response.headers.set('set-cookie', `twiggy_session=${body.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${process.env['NODE_ENV'] === 'production' ? '; Secure' : ''}`);
    return response;
  } catch {
    return Response.json({ error: { code: 'AUTH_SERVICE_UNAVAILABLE', message: 'Account service is unavailable. Try again shortly.' } }, { status: 503 });
  }
}
