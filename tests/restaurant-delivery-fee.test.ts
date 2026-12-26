import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../packages/database/src/index.js';
import { createPrismaRestaurantFeeStore } from '../scripts/configure-restaurant-delivery-fee.js';
import {
  applyRestaurantDeliveryFeeChange,
  parseFeeInrToCents,
  parseAuthorizedRestaurantFeePrincipals,
  parseRestaurantFeeArgs,
  type RestaurantFeeRecord,
  type RestaurantFeeStore,
  type RestaurantFeeTransaction,
} from '../scripts/restaurant-delivery-fee.js';

function createStore(initial: RestaurantFeeRecord | null, principal = 'twiggy_fee_operator') {
  let current = initial;
  const authenticatedPrincipal = vi.fn(async () => principal);
  const findById = vi.fn(async (id: string) => (current?.id === id ? current : null));
  const updateFee = vi.fn(async (id: string, feeCents: number) => {
    if (!current || current.id !== id) throw new Error(`Restaurant ${id} was not found.`);
    current = { ...current, deliveryFeeCents: feeCents };
    return current;
  });
  const transaction = vi.fn(
    async <T>(operation: (transaction: RestaurantFeeTransaction) => Promise<T>) =>
      operation({ authenticatedPrincipal, findById, updateFee }),
  );
  return {
    store: { transaction } satisfies RestaurantFeeStore,
    authenticatedPrincipal,
    findById,
    updateFee,
    transaction,
  };
}

describe('operator restaurant delivery fee configuration', () => {
  it('converts approved INR amounts to exact integer paise, including an explicit zero fee', () => {
    expect(parseFeeInrToCents('0')).toBe(0);
    expect(parseFeeInrToCents('12')).toBe(1200);
    expect(parseFeeInrToCents('12.5')).toBe(1250);
    expect(parseFeeInrToCents('12.05')).toBe(1205);
  });

  it.each(['-1', '1.001', '1e2', '01', ''])('rejects invalid fee amount %s', (value) => {
    expect(() => parseFeeInrToCents(value)).toThrow('non-negative INR amount');
  });

  it('rejects fee amounts outside the database integer range', () => {
    expect(() => parseFeeInrToCents('21474836.48')).toThrow('maximum supported');
  });

  it('requires an explicit single-restaurant apply and change reference without operator identity input', () => {
    expect(() =>
      parseRestaurantFeeArgs([
        '--restaurant-id',
        'R001',
        '--fee-inr',
        '12.50',
        '--change-reference',
        'OPS-42',
      ]),
    ).toThrow('Pass --apply');

    expect(
      parseRestaurantFeeArgs([
        '--restaurant-id',
        'R001',
        '--fee-inr',
        '12.50',
        '--change-reference',
        'OPS-42',
        '--apply',
      ]),
    ).toEqual({
      restaurantId: 'R001',
      feeCents: 1250,
      changeReference: 'OPS-42',
    });
    expect(() =>
      parseRestaurantFeeArgs([
        '--restaurant-id',
        'R001',
        '--fee-inr',
        '12.50',
        '--operator',
        'forged-operator',
        '--change-reference',
        'OPS-42',
        '--apply',
      ]),
    ).toThrow('Unknown option: --operator');
  });

  it('parses an explicit, validated allowlist of PostgreSQL principals', () => {
    expect([...parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator, billing_ops')]).toEqual(
      ['twiggy_fee_operator', 'billing_ops'],
    );
    expect(() => parseAuthorizedRestaurantFeePrincipals(undefined)).toThrow(
      'must configure at least one PostgreSQL role',
    );
    expect(() => parseAuthorizedRestaurantFeePrincipals('')).toThrow(
      'must configure at least one PostgreSQL role',
    );
    for (const malformed of [
      'twiggy_fee_operator,',
      ',twiggy_fee_operator',
      'twiggy_fee_operator,,billing_ops',
      'role; DROP TABLE Restaurant',
      'bad role',
      'a'.repeat(64),
      'twiggy_fee_operator,twiggy_fee_operator',
    ]) {
      expect(() => parseAuthorizedRestaurantFeePrincipals(malformed)).toThrow(
        'invalid or duplicate PostgreSQL role name',
      );
    }
  });

  it('authorizes and attributes the audit to the authenticated database principal', async () => {
    const { store, authenticatedPrincipal, findById, updateFee, transaction } = createStore({
      id: 'R001',
      name: 'Chaat Hub 1',
      deliveryFeeCents: null,
    });
    const audit = await applyRestaurantDeliveryFeeChange(
      store,
      {
        restaurantId: 'R001',
        feeCents: 1250,
        changeReference: 'OPS-42',
      },
      parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator'),
      () => new Date('2026-12-25T17:00:00.000Z'),
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(authenticatedPrincipal).toHaveBeenCalledOnce();
    expect(findById).toHaveBeenCalledWith('R001');
    expect(updateFee).toHaveBeenCalledExactlyOnceWith('R001', 1250);
    expect(audit).toEqual({
      event: 'restaurant.delivery_fee.configured',
      occurredAt: '2026-12-25T17:00:00.000Z',
      operator: 'twiggy_fee_operator',
      changeReference: 'OPS-42',
      restaurant: { id: 'R001', name: 'Chaat Hub 1' },
      previousFeeCents: null,
      newFeeCents: 1250,
    });
  });

  it('rejects an unauthorized database principal before reading or updating the restaurant', async () => {
    const authorizedPrincipals = parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator');
    for (const principal of ['ordinary_app_user', '']) {
      const { store, findById, updateFee } = createStore(
        { id: 'R001', name: 'Chaat Hub 1', deliveryFeeCents: null },
        principal,
      );
      await expect(
        applyRestaurantDeliveryFeeChange(
          store,
          { restaurantId: 'R001', feeCents: 100, changeReference: 'OPS-45' },
          authorizedPrincipals,
        ),
      ).rejects.toThrow(principal ? 'not authorized' : 'missing or invalid');
      expect(findById).not.toHaveBeenCalled();
      expect(updateFee).not.toHaveBeenCalled();
    }

    const { store, updateFee } = createStore({
      id: 'R001',
      name: 'Chaat Hub 1',
      deliveryFeeCents: null,
    });
    await expect(
      applyRestaurantDeliveryFeeChange(
        store,
        { restaurantId: 'R001', feeCents: 100, changeReference: 'OPS-45' },
        new Set(),
      ),
    ).rejects.toThrow('not authorized');
    expect(updateFee).not.toHaveBeenCalled();
  });

  it('does not update when the restaurant does not exist or the fee is invalid', async () => {
    const missing = createStore(null);
    await expect(
      applyRestaurantDeliveryFeeChange(
        missing.store,
        { restaurantId: 'R999', feeCents: 100, changeReference: 'OPS-43' },
        parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator'),
      ),
    ).rejects.toThrow('was not found');
    expect(missing.updateFee).not.toHaveBeenCalled();

    const invalid = createStore({ id: 'R001', name: 'Chaat Hub 1', deliveryFeeCents: null });
    await expect(
      applyRestaurantDeliveryFeeChange(
        invalid.store,
        { restaurantId: 'R001', feeCents: -1, changeReference: 'OPS-44' },
        parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator'),
      ),
    ).rejects.toThrow('non-negative INR amount');
    expect(invalid.transaction).not.toHaveBeenCalled();
  });

  it('does not return a success audit event if the transaction fails during update', async () => {
    const { store, updateFee } = createStore({
      id: 'R001',
      name: 'Chaat Hub 1',
      deliveryFeeCents: null,
    });
    updateFee.mockRejectedValueOnce(new Error('transaction rolled back'));

    await expect(
      applyRestaurantDeliveryFeeChange(
        store,
        { restaurantId: 'R001', feeCents: 100, changeReference: 'OPS-46' },
        parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator'),
      ),
    ).rejects.toThrow('transaction rolled back');
  });

  it('queries session_user and updates through the same Prisma transaction, returning audit only after commit', async () => {
    let committed = false;
    const transactionCalls: string[] = [];
    const rawQuery = vi.fn(async (query: TemplateStringsArray) => {
      transactionCalls.push('principal');
      expect(query.join(' ')).toContain('SELECT session_user::text AS principal');
      return [{ principal: 'twiggy_fee_operator' }];
    });
    const findUnique = vi.fn(async () => ({
      id: 'R001',
      name: 'Chaat Hub 1',
      deliveryFeeCents: null,
    }));
    const update = vi.fn(async () => {
      transactionCalls.push('update');
      return { id: 'R001', name: 'Chaat Hub 1', deliveryFeeCents: 1250 };
    });
    const transactionClient = {
      $queryRaw: rawQuery,
      restaurant: { findUnique, update },
    } as unknown as Prisma.TransactionClient;
    const runTransaction = vi.fn(
      async <T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) => {
        const result = await operation(transactionClient);
        committed = true;
        return result;
      },
    );
    const store = createPrismaRestaurantFeeStore(runTransaction);
    const audit = await applyRestaurantDeliveryFeeChange(
      store,
      { restaurantId: 'R001', feeCents: 1250, changeReference: 'OPS-47' },
      parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator'),
    );

    expect(runTransaction).toHaveBeenCalledOnce();
    expect(rawQuery).toHaveBeenCalledOnce();
    expect(findUnique).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect(transactionCalls).toEqual(['principal', 'update']);
    expect(committed).toBe(true);
    expect(audit.operator).toBe('twiggy_fee_operator');
  });

  it.each([
    ['query error', new Error('principal lookup failed')],
    ['no rows', []],
    ['multiple rows', [{ principal: 'twiggy_fee_operator' }, { principal: 'other' }]],
    ['non-string principal', [{ principal: 42 }]],
  ])('fails closed without update or audit after a %s', async (_caseName, queryResult) => {
    let committed = false;
    const rawQuery = vi.fn(async () => {
      if (queryResult instanceof Error) throw queryResult;
      return queryResult;
    });
    const update = vi.fn(async () => ({
      id: 'R001',
      name: 'Chaat Hub 1',
      deliveryFeeCents: 1250,
    }));
    const transactionClient = {
      $queryRaw: rawQuery,
      restaurant: {
        findUnique: vi.fn(),
        update,
      },
    } as unknown as Prisma.TransactionClient;
    const runTransaction = vi.fn(
      async <T>(operation: (transaction: Prisma.TransactionClient) => Promise<T>) => {
        const result = await operation(transactionClient);
        committed = true;
        return result;
      },
    );
    const store = createPrismaRestaurantFeeStore(runTransaction);

    await expect(
      applyRestaurantDeliveryFeeChange(
        store,
        { restaurantId: 'R001', feeCents: 1250, changeReference: 'OPS-48' },
        parseAuthorizedRestaurantFeePrincipals('twiggy_fee_operator'),
      ),
    ).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    expect(committed).toBe(false);
  });
});
