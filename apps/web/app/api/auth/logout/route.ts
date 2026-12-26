import { commerceApiBaseUrl } from '../../../../lib/genie';

export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  const session = request.headers.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith('twiggy_session='))?.slice('twiggy_session='.length);
  if (session && /^[A-Za-z0-9_-]{40,100}$/.test(session)) {
    await fetch(`${commerceApiBaseUrl()}/api/auth/logout`, { method: 'POST', headers: { authorization: `Bearer ${session}` }, cache: 'no-store' }).catch(() => undefined);
  }
  const response = new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  response.headers.set('set-cookie', `twiggy_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${process.env['NODE_ENV'] === 'production' ? '; Secure' : ''}`);
  return response;
}
