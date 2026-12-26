import { z } from 'zod';
import {
  authenticateGenieRequest,
  currentBearer,
  getGenieErrorMessage,
  getOrCreateConversation,
  logGenieError,
  streamGenieReply,
} from '../../../../lib/genie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const requestSchema = z
  .object({ message: z.string().trim().min(1).max(4000), conversationId: z.uuid().optional() })
  .strict();

export async function POST(request: Request) {
  const token = currentBearer(request);
  if (!token)
    return Response.json(
      { error: { code: 'UNAUTHENTICATED', message: 'Sign in to use Genie.' } },
      { status: 401 },
    );
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'Send a message up to 4,000 characters.' } },
      { status: 400 },
    );
  const user = await authenticateGenieRequest(token);
  if (!user)
    return Response.json(
      {
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Your session is invalid or expired. Sign in again.',
        },
      },
      { status: 401 },
    );
  const conversation = getOrCreateConversation(user.id, parsed.data.conversationId);
  if (!conversation)
    return Response.json(
      {
        error: {
          code: 'CONVERSATION_NOT_FOUND',
          message: 'This conversation is unavailable. Start a new one.',
        },
      },
      { status: 404 },
    );
  try {
    return await streamGenieReply({
      request,
      token,
      user,
      conversation,
      message: parsed.data.message,
    });
  } catch (error) {
    const sensitiveValues = [parsed.data.message, token, user.name ?? '', user.city ?? ''];
    logGenieError('chat-request-setup', error, undefined, sensitiveValues);
    const message = getGenieErrorMessage(
      error,
      'Genie could not connect to the authenticated commerce tools. Try again shortly.',
      sensitiveValues,
    );
    return Response.json({ error: { code: 'GENIE_UNAVAILABLE', message } }, { status: 503 });
  }
}
