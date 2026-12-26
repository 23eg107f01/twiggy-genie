import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  appendApprovedOrder,
  authenticateGenieRequest,
  closeGenieMcpResources,
  createMcpTimeoutFetch,
  currentBearer,
  genieMcpOperationTimeoutMs,
  getOrCreateConversation,
  getPendingCheckout,
  issueHighValueApprovalProof,
  withGenieTimeout,
  verifyHighValueApprovalProof,
} from '../../../../lib/genie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const requestSchema = z
  .object({
    conversationId: z.uuid(),
    confirmationId: z.string().min(40).max(100),
    highValueConfirmationToken: z.string().min(40).max(100).optional(),
    action: z.enum(['approve', 'confirm_high_value']),
    approvalProof: z.string().min(40).max(200).optional(),
  })
  .strict();

function failure(code: string, message: string, status: number) {
  return Response.json(
    { error: { code, message } },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}

export async function POST(request: Request) {
  const token = currentBearer(request);
  if (!token) return failure('UNAUTHENTICATED', 'Sign in to continue.', 401);
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return failure('INVALID_REQUEST', 'The order approval request is invalid.', 400);
  const user = await authenticateGenieRequest(token);
  if (!user)
    return failure('UNAUTHENTICATED', 'Your session is invalid or expired. Sign in again.', 401);

  const conversation = getOrCreateConversation(user.id, parsed.data.conversationId);
  if (!conversation)
    return failure(
      'CONVERSATION_NOT_FOUND',
      'This conversation is unavailable. Start a new one.',
      404,
    );
  const pending = getPendingCheckout(conversation, parsed.data.confirmationId);
  if (!pending)
    return failure(
      'CHECKOUT_PREVIEW_REQUIRED',
      'Request a fresh order preview before approving.',
      409,
    );
  if (pending.isPlacing)
    return failure('ORDER_IN_PROGRESS', 'This order approval is already being processed.', 409);

  if (parsed.data.action === 'approve' && pending.requiresHighValueConfirmation) {
    if (
      !pending.highValueConfirmationToken ||
      parsed.data.highValueConfirmationToken !== pending.highValueConfirmationToken ||
      parsed.data.approvalProof
    ) {
      return failure(
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        'Approve this exact preview, then confirm the high-value order separately.',
        409,
      );
    }
    const approvalProof = issueHighValueApprovalProof(
      user.id,
      token,
      pending.confirmationId,
      pending.highValueConfirmationToken,
    );
    pending.userApproved = true;
    pending.approvalProof = approvalProof;
    return Response.json(
      {
        requiresHighValueConfirmation: true,
        approvalProof,
        message:
          'This exact preview is approved. Confirm once more to place the order over INR 2,000.',
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  }

  if (parsed.data.action === 'confirm_high_value') {
    if (
      !pending.requiresHighValueConfirmation ||
      !pending.highValueConfirmationToken ||
      parsed.data.highValueConfirmationToken !== pending.highValueConfirmationToken ||
      !pending.userApproved ||
      !pending.approvalProof ||
      parsed.data.approvalProof !== pending.approvalProof ||
      !verifyHighValueApprovalProof(
        user.id,
        token,
        pending.confirmationId,
        pending.highValueConfirmationToken,
        parsed.data.approvalProof ?? '',
      )
    ) {
      return failure(
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        'Approve this exact preview first, then confirm it again to place the order.',
        409,
      );
    }
  } else if (parsed.data.highValueConfirmationToken || parsed.data.approvalProof) {
    return failure(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      'This order does not have a pending high-value approval step.',
      409,
    );
  }

  pending.userApproved = true;
  pending.isPlacing = true;
  const client = new Client({ name: 'twiggy-genie-explicit-checkout', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(process.env['MCP_SERVER_URL'] ?? 'http://localhost:4100/mcp'),
    {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: createMcpTimeoutFetch(),
    },
  );
  try {
    await withGenieTimeout('MCP connection', genieMcpOperationTimeoutMs, async () => {
      await client.connect(transport);
    });
    const result = await withGenieTimeout('MCP order placement', genieMcpOperationTimeoutMs, () =>
      client.callTool({
        name: 'place_order',
        arguments: {
          confirmationId: pending.confirmationId,
          idempotencyKey: pending.idempotencyKey,
          ...(pending.highValueConfirmationToken
            ? { highValueConfirmationToken: pending.highValueConfirmationToken }
            : {}),
        },
      }),
    );
    const resultContent = result.structuredContent as Record<string, unknown> | undefined;
    if (result.isError) {
      const structured = resultContent?.['error'];
      const error =
        typeof structured === 'object' && structured !== null
          ? (structured as Record<string, unknown>)
          : {};
      conversation.pendingCheckout = null;
      return failure(
        typeof error['code'] === 'string' ? error['code'] : 'ORDER_NOT_PLACED',
        typeof error['message'] === 'string'
          ? error['message']
          : 'The commerce service did not confirm this order.',
        409,
      );
    }
    const order = resultContent?.['result'];
    if (
      typeof order !== 'object' ||
      order === null ||
      !('id' in order) ||
      typeof order['id'] !== 'string' ||
      order['id'].length === 0 ||
      !('status' in order) ||
      typeof order['status'] !== 'string' ||
      order['status'].length === 0
    ) {
      conversation.pendingCheckout = null;
      return failure(
        'ORDER_RESULT_UNCONFIRMED',
        'The commerce service did not return a confirmed order. Check your order history before trying again.',
        502,
      );
    }
    const confirmed = order as Record<string, unknown>;
    appendApprovedOrder(conversation, confirmed);
    return Response.json(
      { ok: true, order: confirmed },
      { headers: { 'cache-control': 'no-store' } },
    );
  } catch {
    conversation.pendingCheckout = null;
    return failure(
      'ORDER_RESULT_UNCONFIRMED',
      'The approval result could not be verified. Check your order history before trying again.',
      502,
    );
  } finally {
    await closeGenieMcpResources(client, transport);
    if (conversation.pendingCheckout === pending) pending.isPlacing = false;
  }
}
