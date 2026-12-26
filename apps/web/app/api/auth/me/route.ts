import { commerceApiBaseUrl } from '../../../../lib/genie';

export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  const session = request.headers.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith('twiggy_session='))?.slice('twiggy_session='.length);
  if (!session) return Response.json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in to continue.' } }, { status: 401 });
  try {
    const response = await fetch(`${commerceApiBaseUrl()}/api/auth/me`, { headers: { authorization: `Bearer ${session}` }, cache: 'no-store' });
    return new Response(response.body, { status: response.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  } catch {
    return Response.json({ error: { code: 'AUTH_SERVICE_UNAVAILABLE', message: 'Account service is unavailable. Try again shortly.' } }, { status: 503 });
  }
}
