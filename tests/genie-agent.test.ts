import { describe, expect, it } from 'vitest';
import { getOrCreateConversation, getPendingCheckout, isModelToolAllowed } from '../apps/web/lib/genie.js';

describe('Genie conversation safety', () => {
  it('binds conversation IDs to the authenticated user and rejects cross-user access', () => {
    const owner = getOrCreateConversation('genie-test-owner');
    expect(owner).not.toBeNull();
    expect(getOrCreateConversation('genie-test-owner', owner!.id)).toBe(owner);
    expect(getOrCreateConversation('genie-test-other', owner!.id)).toBeNull();
  });

  it('does not expose place_order to the language model', () => {
    const tools = [
      'search_restaurants', 'get_menu', 'add_to_cart', 'update_cart_item', 'remove_from_cart', 'clear_cart',
      'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order', 'untrusted_future_tool',
    ];
    expect(tools.filter(isModelToolAllowed)).toEqual([
      'search_restaurants', 'get_menu', 'add_to_cart', 'update_cart_item', 'remove_from_cart', 'clear_cart',
      'view_cart', 'preview_order', 'track_order', 'cancel_order',
    ]);
  });

  it('only returns the exact, unexpired server-side checkout preview', () => {
    const conversation = getOrCreateConversation('genie-checkout-owner')!;
    conversation.pendingCheckout = {
      confirmationId: 'confirmation-id',
      idempotencyKey: 'idempotency-key',
      requiresHighValueConfirmation: false,
      userApproved: false,
      isPlacing: false,
      expiresAt: Date.now() + 1_000,
    };
    expect(getPendingCheckout(conversation, 'another-confirmation')).toBeNull();
    expect(getPendingCheckout(conversation, 'confirmation-id')).toBe(conversation.pendingCheckout);
    conversation.pendingCheckout.expiresAt = Date.now() - 1;
    expect(getPendingCheckout(conversation, 'confirmation-id')).toBeNull();
    expect(conversation.pendingCheckout).toBeNull();
  });
});
