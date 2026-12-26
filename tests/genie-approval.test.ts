import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mcp = vi.hoisted(() => ({
  connect: vi.fn(async () => undefined),
  callTool: vi.fn(),
  close: vi.fn(async () => undefined),
  transportClose: vi.fn(async () => undefined),
}));

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = mcp.connect;
    callTool = mcp.callTool;
    close = mcp.close;
  },
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    close = mcp.transportClose;
  },
}));

import { POST } from '../apps/web/app/api/genie/approve/route.js';
import { getOrCreateConversation } from '../apps/web/lib/genie.js';

const userId = 'genie-approval-test-user';
const token = 't'.repeat(43);
const confirmationId = 'c'.repeat(43);
const highValueToken = 'h'.repeat(43);

function setPendingCheckout(highValue = false) {
  const conversation = getOrCreateConversation(userId)!;
  conversation.pendingCheckout = {
    confirmationId,
    idempotencyKey: 'server-generated-idempotency-key',
    ...(highValue ? { highValueConfirmationToken: highValueToken } : {}),
    requiresHighValueConfirmation: highValue,
    userApproved: false,
    isPlacing: false,
    expiresAt: Date.now() + 60_000,
  };
  return conversation;
}

async function approve(data: Record<string, unknown>) {
  return POST(
    new Request('http://localhost/api/genie/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `twiggy_session=${token}` },
      body: JSON.stringify(data),
    }),
  );
}

describe('Genie checkout approval', () => {
  const originalCommerceApiUrl = process.env['COMMERCE_API_URL'];

  beforeEach(() => {
    vi.resetAllMocks();
    process.env['COMMERCE_API_URL'] = 'http://commerce.test';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ user: { id: userId } })),
    );
    mcp.callTool.mockResolvedValue({
      structuredContent: { result: { id: 'order-123', status: 'PLACED', totalCents: 12500 } },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalCommerceApiUrl === undefined) delete process.env['COMMERCE_API_URL'];
    else process.env['COMMERCE_API_URL'] = originalCommerceApiUrl;
  });

  it('rejects an approval without the matching server-generated preview', async () => {
    const conversation = setPendingCheckout();
    const response = await approve({
      conversationId: conversation.id,
      confirmationId: 'x'.repeat(43),
      action: 'approve',
    });

    expect(response.status).toBe(409);
    expect(mcp.callTool).not.toHaveBeenCalled();
  });

  it('cannot use an older preview after the conversation has a different pending preview', async () => {
    const conversation = setPendingCheckout();
    const oldPreviewId = conversation.pendingCheckout!.confirmationId;
    conversation.pendingCheckout = {
      ...conversation.pendingCheckout!,
      confirmationId: 'n'.repeat(43),
      idempotencyKey: 'new-preview-idempotency-key',
    };

    const response = await approve({
      conversationId: conversation.id,
      confirmationId: oldPreviewId,
      action: 'approve',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'CHECKOUT_PREVIEW_REQUIRED' },
    });
    expect(mcp.callTool).not.toHaveBeenCalled();
  });

  it('places a normal order through MCP using the exact pending preview after approval', async () => {
    const conversation = setPendingCheckout();
    const response = await approve({
      conversationId: conversation.id,
      confirmationId,
      action: 'approve',
    });

    expect(response.status).toBe(200);
    expect(mcp.callTool).toHaveBeenCalledWith({
      name: 'place_order',
      arguments: { confirmationId, idempotencyKey: 'server-generated-idempotency-key' },
    });
    expect(conversation.pendingCheckout).toBeNull();
    expect((await response.json()).order).toMatchObject({ id: 'order-123', status: 'PLACED' });
  });

  it('does not report success when the MCP placement tool rejects the order', async () => {
    const conversation = setPendingCheckout();
    mcp.callTool.mockResolvedValue({
      isError: true,
      structuredContent: {
        error: { code: 'CONFIRMATION_STALE', message: 'The cart changed after preview.' },
      },
    });

    const response = await approve({
      conversationId: conversation.id,
      confirmationId,
      action: 'approve',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'CONFIRMATION_STALE', message: 'The cart changed after preview.' },
    });
    expect(conversation.pendingCheckout).toBeNull();
  });

  it('does not report success for an incomplete MCP order result', async () => {
    const conversation = setPendingCheckout();
    mcp.callTool.mockResolvedValue({
      structuredContent: { result: { id: null, status: 'PLACED' } },
    });

    const response = await approve({
      conversationId: conversation.id,
      confirmationId,
      action: 'approve',
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: 'ORDER_RESULT_UNCONFIRMED' },
    });
    expect(conversation.pendingCheckout).toBeNull();
  });

  it('requires a separate explicit high-value approval before placing through MCP', async () => {
    const conversation = setPendingCheckout(true);
    const firstApproval = await approve({
      conversationId: conversation.id,
      confirmationId,
      highValueConfirmationToken: highValueToken,
      action: 'approve',
    });
    const firstResult = (await firstApproval.json()) as { approvalProof: string };

    expect(firstApproval.status).toBe(200);
    expect(firstResult.approvalProof).toBeTruthy();
    expect(mcp.callTool).not.toHaveBeenCalled();

    const rejectedSecondStep = await approve({
      conversationId: conversation.id,
      confirmationId,
      highValueConfirmationToken: highValueToken,
      action: 'confirm_high_value',
    });
    expect(rejectedSecondStep.status).toBe(409);
    expect(mcp.callTool).not.toHaveBeenCalled();

    const secondApproval = await approve({
      conversationId: conversation.id,
      confirmationId,
      highValueConfirmationToken: highValueToken,
      approvalProof: firstResult.approvalProof,
      action: 'confirm_high_value',
    });
    expect(secondApproval.status).toBe(200);
    expect(mcp.callTool).toHaveBeenCalledWith({
      name: 'place_order',
      arguments: {
        confirmationId,
        idempotencyKey: 'server-generated-idempotency-key',
        highValueConfirmationToken: highValueToken,
      },
    });
  });

  it('does not allow a different user to approve the conversation', async () => {
    const ownerConversation = getOrCreateConversation('different-genie-owner')!;
    ownerConversation.pendingCheckout = {
      confirmationId,
      idempotencyKey: 'server-generated-idempotency-key',
      requiresHighValueConfirmation: false,
      userApproved: false,
      isPlacing: false,
      expiresAt: Date.now() + 60_000,
    };
    const response = await approve({
      conversationId: ownerConversation.id,
      confirmationId,
      action: 'approve',
    });

    expect(response.status).toBe(404);
    expect(mcp.callTool).not.toHaveBeenCalled();
  });
});
