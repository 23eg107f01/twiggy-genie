import { describe, expect, it } from 'vitest';
import {
  assertCartRemovalSafety,
  estimateEtaMinutes,
  restaurantAvailabilityRejection,
  validateDeliveryFeeCents,
} from '../services/commerce-api/src/commerce.js';

describe('commerce validation', () => {
  it('keeps the deterministic ETA formula for valid inputs', () => {
    expect(
      estimateEtaMinutes(
        { latitude: 12.97, longitude: 77.59 },
        { latitude: 12.97, longitude: 77.59 },
        20,
      ),
    ).toBe(20);
  });

  it.each([
    ['missing coordinates', { latitude: null, longitude: 77.59 }],
    ['non-finite coordinates', { latitude: Number.NaN, longitude: 77.59 }],
    ['out-of-range coordinates', { latitude: 91, longitude: 77.59 }],
  ])('returns no ETA for %s', (_label, restaurant) => {
    expect(estimateEtaMinutes(restaurant, { latitude: 12.97, longitude: 77.59 }, 20)).toBeNull();
  });

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])(
    'returns no ETA for invalid preparation time %s',
    (preparationMinutes) => {
      expect(
        estimateEtaMinutes(
          { latitude: 12.97, longitude: 77.59 },
          { latitude: 12.97, longitude: 77.59 },
          preparationMinutes,
        ),
      ).toBeNull();
    },
  );

  it('distinguishes missing and invalid delivery fees from valid zero fees', () => {
    expect(validateDeliveryFeeCents(0)).toBeNull();
    expect(validateDeliveryFeeCents(500)).toBeNull();
    expect(validateDeliveryFeeCents(null)).toBe('DELIVERY_FEE_UNAVAILABLE');
    expect(validateDeliveryFeeCents(-1)).toBe('DELIVERY_FEE_INVALID');
    expect(validateDeliveryFeeCents(1.5)).toBe('DELIVERY_FEE_INVALID');
    expect(validateDeliveryFeeCents(Number.NaN)).toBe('DELIVERY_FEE_INVALID');
  });

  it('rejects restaurants that are closed or explicitly unavailable for delivery', () => {
    expect(restaurantAvailabilityRejection({ isOpen: false, deliveryAvailable: true })).toEqual({
      code: 'RESTAURANT_CLOSED',
      message: 'The restaurant is closed.',
    });
    expect(restaurantAvailabilityRejection({ isOpen: true, deliveryAvailable: false })).toEqual({
      code: 'RESTAURANT_UNAVAILABLE',
      message: 'The restaurant is not accepting delivery orders.',
    });
    expect(restaurantAvailabilityRejection({ isOpen: true, deliveryAvailable: true })).toBeNull();
  });

  it('allows removals that reduce existing safety violations and allows clearing', () => {
    const dish = {
      id: 'non-veg',
      vegType: 'nonveg' as const,
      isVegetarian: false,
      isJainFriendly: false,
      allergens: [],
      allergenMetadataKnown: true,
      ingredientMetadataKnown: true,
      priceCents: 1_000,
    };
    const item = { dish, quantity: 1 };
    const vegetarian = { diet: 'veg' as const, allergens: [], defaultBudgetCents: null };

    expect(() => assertCartRemovalSafety([item], [], vegetarian)).not.toThrow();
    expect(() => assertCartRemovalSafety([item], [item], vegetarian)).not.toThrow();
  });
});
