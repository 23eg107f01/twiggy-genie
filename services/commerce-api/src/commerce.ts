import { createHash, randomBytes } from 'node:crypto';
import { Prisma, type PrismaClient } from '@twiggy-genie/database';
import {
  evaluateCartSafety,
  type CartSafetyItem,
  type DietaryAllergenProfile,
  type SafetyRejection,
} from '@twiggy-genie/guardrails';

const checkoutTtlMs = 5 * 60 * 1000;
const simulatorStepMs = 60 * 1000;
const orderStatuses = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
type ActiveStatus = (typeof orderStatuses)[number];

export class CommerceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CommerceError';
  }
}

export function assertCartMutationSafety(
  items: readonly CartSafetyItem[],
  profile: DietaryAllergenProfile,
) {
  const result = evaluateCartSafety(items, profile);
  const rejection = result.rejections.find((item) => item.code !== 'CONFIRMATION_REQUIRED');
  if (rejection) {
    throw new CommerceError(
      rejection.code,
      rejection.code === 'INVALID_QUANTITY' ? 400 : 422,
      rejection.message,
    );
  }
  return result;
}

const cartInclude = {
  restaurant: true,
  items: {
    include: { dish: { include: { restaurant: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
} as const;

function tokenHash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function cartHash(items: readonly { dishId: string; quantity: number; unitPriceCents?: number }[]) {
  const normalized = [...items]
    .map((item) => ({
      dishId: item.dishId,
      quantity: item.quantity,
      ...(item.unitPriceCents !== undefined ? { unitPriceCents: item.unitPriceCents } : {}),
    }))
    .sort((left, right) => left.dishId.localeCompare(right.dishId));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function deliveryAddressHash(address: {
  id: string;
  label: string | null;
  line1: string;
  line2: string | null;
  city: string;
  region: string | null;
  postalCode: string | null;
  countryCode: string;
  latitude: number | null;
  longitude: number | null;
}) {
  return createHash('sha256').update(JSON.stringify(address)).digest('hex');
}

function distanceKm(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const deltaLat = radians(b.latitude - a.latitude);
  const deltaLon = radians(b.longitude - a.longitude);
  const haversine =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(deltaLon / 2) ** 2;
  const boundedHaversine = Math.min(1, Math.max(0, haversine));
  return 6371 * 2 * Math.atan2(Math.sqrt(boundedHaversine), Math.sqrt(1 - boundedHaversine));
}

export function estimateEtaMinutes(
  restaurant: { latitude: number | null; longitude: number | null },
  address: { latitude: number | null; longitude: number | null },
  preparationMinutes: number,
): number | null {
  const validCoordinates = (point: {
    latitude: number | null;
    longitude: number | null;
  }): point is { latitude: number; longitude: number } =>
    point.latitude !== null &&
    point.longitude !== null &&
    Number.isFinite(point.latitude) &&
    Number.isFinite(point.longitude) &&
    point.latitude >= -90 &&
    point.latitude <= 90 &&
    point.longitude >= -180 &&
    point.longitude <= 180;
  if (
    !validCoordinates(restaurant) ||
    !validCoordinates(address) ||
    !Number.isSafeInteger(preparationMinutes) ||
    preparationMinutes <= 0
  )
    return null;
  const straightLineKm = distanceKm(restaurant, address);
  const simulatorRoadKm = straightLineKm * 1.25;
  const travelMinutes = Math.ceil((simulatorRoadKm / 25) * 60);
  const etaMinutes = preparationMinutes + travelMinutes;
  return Number.isSafeInteger(etaMinutes) ? etaMinutes : null;
}

export function validateDeliveryFeeCents(
  feeCents: number | null,
): 'DELIVERY_FEE_UNAVAILABLE' | 'DELIVERY_FEE_INVALID' | null {
  if (feeCents === null) return 'DELIVERY_FEE_UNAVAILABLE';
  if (!Number.isSafeInteger(feeCents) || feeCents < 0) return 'DELIVERY_FEE_INVALID';
  return null;
}

export function restaurantAvailabilityRejection(restaurant: {
  isOpen: boolean | null;
  deliveryAvailable: boolean | null;
}): { code: 'RESTAURANT_CLOSED' | 'RESTAURANT_UNAVAILABLE'; message: string } | null {
  if (restaurant.isOpen === false)
    return { code: 'RESTAURANT_CLOSED', message: 'The restaurant is closed.' };
  if (restaurant.deliveryAvailable === false)
    return {
      code: 'RESTAURANT_UNAVAILABLE',
      message: 'The restaurant is not accepting delivery orders.',
    };
  return null;
}

export function assertCartRemovalSafety(
  before: readonly CartSafetyItem[],
  after: readonly CartSafetyItem[],
  profile: DietaryAllergenProfile,
) {
  const beforeCounts = new Map<string, number>();
  for (const rejection of evaluateCartSafety(before, profile).rejections) {
    if (rejection.code === 'CONFIRMATION_REQUIRED') continue;
    const key = JSON.stringify([rejection.code, rejection.dishId, rejection.allergen]);
    beforeCounts.set(key, (beforeCounts.get(key) ?? 0) + 1);
  }
  const afterCounts = new Map<string, number>();
  for (const rejection of evaluateCartSafety(after, profile).rejections) {
    if (rejection.code === 'CONFIRMATION_REQUIRED') continue;
    const key = JSON.stringify([rejection.code, rejection.dishId, rejection.allergen]);
    afterCounts.set(key, (afterCounts.get(key) ?? 0) + 1);
    if (afterCounts.get(key)! > (beforeCounts.get(key) ?? 0)) {
      throw new CommerceError(
        rejection.code,
        rejection.code === 'INVALID_QUANTITY' ? 400 : 422,
        rejection.message,
      );
    }
  }
}

function sourceRecord(value: Prisma.JsonValue): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function dishSafetyInput(dish: {
  id: string;
  name: string;
  vegType: 'veg' | 'egg' | 'nonveg' | null;
  isVegetarian: boolean | null;
  isJainFriendly: boolean | null;
  allergens: string[];
  priceCents: number;
  sourceAttributes: Prisma.JsonValue;
}) {
  const source = sourceRecord(dish.sourceAttributes);
  return {
    id: dish.id,
    name: dish.name,
    vegType: dish.vegType,
    isVegetarian: dish.isVegetarian,
    isJainFriendly: dish.isJainFriendly,
    allergens: dish.allergens,
    allergenMetadataKnown: Object.hasOwn(source, 'allergens') && Array.isArray(source['allergens']),
    ...(Array.isArray(source['ingredients'])
      ? {
          ingredients: source['ingredients'].filter(
            (item): item is string => typeof item === 'string',
          ),
        }
      : {}),
    ingredientMetadataKnown: Array.isArray(source['ingredients']),
    priceCents: dish.priceCents,
  };
}

function throwCartLockFailure() {
  throw new CommerceError('CART_NOT_FOUND', 404, 'No active cart is available for this account.');
}

export class CommerceService {
  constructor(private readonly prisma: PrismaClient) {}

  private async ensureActiveCart(userId: string) {
    let cart = await this.prisma.cart.findFirst({ where: { userId, status: 'ACTIVE' } });
    if (cart) return cart;
    try {
      cart = await this.prisma.cart.create({ data: { userId } });
      return cart;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const raced = await this.prisma.cart.findFirst({ where: { userId, status: 'ACTIVE' } });
        if (raced) return raced;
      }
      throw error;
    }
  }

  private async touchCart(
    tx: Prisma.TransactionClient,
    cartId: string,
    userId: string,
    restaurantId?: string,
  ) {
    const changed = await tx.cart.updateMany({
      where: { id: cartId, userId, status: 'ACTIVE' },
      data: { updatedAt: new Date(), ...(restaurantId ? { restaurantId } : {}) },
    });
    if (changed.count !== 1) throwCartLockFailure();
  }

  private assertDishOrderable(dish: {
    isAvailable: boolean | null;
    restaurant: { isOpen: boolean | null; deliveryAvailable: boolean | null };
  }) {
    if (dish.isAvailable === false)
      throw new CommerceError('DISH_UNAVAILABLE', 409, 'The dish is unavailable.');
    const rejection = restaurantAvailabilityRejection(dish.restaurant);
    if (rejection) throw new CommerceError(rejection.code, 409, rejection.message);
  }

  private async assertCartSafety(
    tx: Prisma.TransactionClient,
    userId: string,
    cartId: string,
    dishId: string,
    quantity: number,
    mode: 'add' | 'set',
  ) {
    const [profile, items] = await Promise.all([
      tx.userProfile.findUnique({
        where: { userId },
        select: { diet: true, allergens: true, defaultBudgetCents: true },
      }),
      tx.cartItem.findMany({ where: { cartId }, include: { dish: true } }),
    ]);
    const existing = items.find((item) => item.dishId === dishId);
    const candidateQuantity = mode === 'add' ? quantity + (existing?.quantity ?? 0) : quantity;
    const safetyItems: CartSafetyItem[] = items
      .filter((item) => item.dishId !== dishId)
      .map((item) => ({
        dish: dishSafetyInput(item.dish),
        quantity: item.quantity,
      }));
    const candidateDish = existing?.dish;
    if (candidateDish) {
      safetyItems.push({ dish: dishSafetyInput(candidateDish), quantity: candidateQuantity });
    } else {
      const candidate = await tx.dish.findUnique({ where: { id: dishId } });
      if (!candidate) throw new CommerceError('DISH_NOT_FOUND', 404, 'Dish not found.');
      safetyItems.push({ dish: dishSafetyInput(candidate), quantity: candidateQuantity });
    }
    assertCartMutationSafety(safetyItems, {
      diet: profile?.diet ?? null,
      allergens: profile?.allergens ?? [],
      defaultBudgetCents: profile?.defaultBudgetCents ?? null,
    });
  }

  async getCart(userId: string) {
    const cart = await this.prisma.cart.findFirst({
      where: { userId, status: 'ACTIVE' },
      include: cartInclude,
    });
    if (!cart) return { id: null, restaurant: null, items: [], subtotalCents: 0 };
    const items = cart.items.map((item) => ({
      id: item.id,
      dishId: item.dishId,
      name: item.dish.name,
      quantity: item.quantity,
      unitPriceCents: item.dish.priceCents,
      lineTotalCents: item.dish.priceCents * item.quantity,
      available: item.dish.isAvailable !== false,
      restaurantOpen: item.dish.restaurant.isOpen !== false,
    }));
    return {
      id: cart.id,
      restaurant: cart.restaurant
        ? { id: cart.restaurant.id, name: cart.restaurant.name, city: cart.restaurant.city }
        : null,
      items,
      subtotalCents: items.reduce((total, item) => total + item.lineTotalCents, 0),
    };
  }

  async addItem(userId: string, dishId: string, quantity: number) {
    return this.prisma
      .$transaction(async (tx) => {
        const dish = await tx.dish.findUnique({
          where: { id: dishId },
          include: { restaurant: true },
        });
        if (!dish) throw new CommerceError('DISH_NOT_FOUND', 404, 'Dish not found.');
        this.assertDishOrderable(dish);
        const cart = await this.ensureActiveCart(userId);
        if (cart.restaurantId && cart.restaurantId !== dish.restaurantId) {
          throw new CommerceError(
            'CART_RESTAURANT_MISMATCH',
            409,
            'An active cart can contain dishes from one restaurant only.',
          );
        }
        const existing = await tx.cartItem.findUnique({
          where: { cartId_dishId: { cartId: cart.id, dishId } },
        });
        if ((existing?.quantity ?? 0) + quantity > 99)
          throw new CommerceError('INVALID_QUANTITY', 400, 'Cart item quantity cannot exceed 99.');
        await this.assertCartSafety(tx, userId, cart.id, dishId, quantity, 'add');
        await this.touchCart(tx, cart.id, userId, dish.restaurantId);
        if (existing)
          await tx.cartItem.update({
            where: { id: existing.id },
            data: { quantity: existing.quantity + quantity },
          });
        else await tx.cartItem.create({ data: { cartId: cart.id, dishId, quantity } });
        return cart.id;
      })
      .then(() => this.getCart(userId));
  }

  async updateItem(userId: string, dishId: string, quantity: number) {
    const cart = await this.prisma.cart.findFirst({ where: { userId, status: 'ACTIVE' } });
    if (!cart)
      throw new CommerceError(
        'CART_NOT_FOUND',
        404,
        'No active cart is available for this account.',
      );
    await this.prisma.$transaction(async (tx) => {
      await this.touchCart(tx, cart.id, userId);
      const item = await tx.cartItem.findUnique({
        where: { cartId_dishId: { cartId: cart.id, dishId } },
        include: { dish: { include: { restaurant: true } } },
      });
      if (!item)
        throw new CommerceError('CART_ITEM_NOT_FOUND', 404, 'The dish is not in this cart.');
      this.assertDishOrderable(item.dish);
      await this.assertCartSafety(tx, userId, cart.id, dishId, quantity, 'set');
      await tx.cartItem.update({ where: { id: item.id }, data: { quantity } });
    });
    return this.getCart(userId);
  }

  async removeItem(userId: string, dishId: string) {
    const cart = await this.prisma.cart.findFirst({ where: { userId, status: 'ACTIVE' } });
    if (!cart)
      throw new CommerceError(
        'CART_NOT_FOUND',
        404,
        'No active cart is available for this account.',
      );
    await this.prisma.$transaction(async (tx) => {
      await this.touchCart(tx, cart.id, userId);
      const before = await tx.cartItem.findMany({
        where: { cartId: cart.id },
        include: { dish: true },
      });
      const deleted = await tx.cartItem.deleteMany({ where: { cartId: cart.id, dishId } });
      if (deleted.count === 0)
        throw new CommerceError('CART_ITEM_NOT_FOUND', 404, 'The dish is not in this cart.');
      const after = await tx.cartItem.findMany({
        where: { cartId: cart.id },
        include: { dish: true },
      });
      const profile = await tx.userProfile.findUnique({
        where: { userId },
        select: { diet: true, allergens: true, defaultBudgetCents: true },
      });
      assertCartRemovalSafety(
        before.map((item) => ({ dish: dishSafetyInput(item.dish), quantity: item.quantity })),
        after.map((item) => ({ dish: dishSafetyInput(item.dish), quantity: item.quantity })),
        {
          diet: profile?.diet ?? null,
          allergens: profile?.allergens ?? [],
          defaultBudgetCents: profile?.defaultBudgetCents ?? null,
        },
      );
      if (after.length === 0) {
        await tx.cart.update({ where: { id: cart.id }, data: { restaurantId: null } });
      }
    });
    return this.getCart(userId);
  }

  async clearCart(userId: string) {
    const cart = await this.prisma.cart.findFirst({ where: { userId, status: 'ACTIVE' } });
    if (!cart) return this.getCart(userId);
    await this.prisma.$transaction(async (tx) => {
      await this.touchCart(tx, cart.id, userId);
      const before = await tx.cartItem.findMany({
        where: { cartId: cart.id },
        include: { dish: true },
      });
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      await tx.cart.update({ where: { id: cart.id }, data: { restaurantId: null } });
      const profile = await tx.userProfile.findUnique({
        where: { userId },
        select: { diet: true, allergens: true, defaultBudgetCents: true },
      });
      assertCartRemovalSafety(
        before.map((item) => ({ dish: dishSafetyInput(item.dish), quantity: item.quantity })),
        [],
        {
          diet: profile?.diet ?? null,
          allergens: profile?.allergens ?? [],
          defaultBudgetCents: profile?.defaultBudgetCents ?? null,
        },
      );
    });
    return this.getCart(userId);
  }

  private async loadPreviewData(tx: Prisma.TransactionClient, userId: string, addressId?: string) {
    const cart = await tx.cart.findFirst({
      where: { userId, status: 'ACTIVE' },
      include: cartInclude,
    });
    if (!cart || cart.items.length === 0)
      throw new CommerceError('CART_EMPTY', 409, 'The active cart is empty.');
    const profile = await tx.userProfile.findUnique({
      where: { userId },
      include: { deliveryAddress: true },
    });
    const address = addressId
      ? await tx.address.findFirst({ where: { id: addressId, userId } })
      : (profile?.deliveryAddress ?? null);
    if (!address)
      throw new CommerceError(
        'DELIVERY_ADDRESS_REQUIRED',
        409,
        'Choose a delivery address owned by this account.',
      );
    const restaurant = cart.restaurant ?? cart.items[0]!.dish.restaurant;
    const availabilityRejections: Array<{ code: string; message: string }> = [];
    const restaurantRejection = restaurantAvailabilityRejection(restaurant);
    if (restaurantRejection) availabilityRejections.push(restaurantRejection);
    if (cart.items.some((item) => item.dish.restaurantId !== restaurant.id))
      availabilityRejections.push({
        code: 'CART_RESTAURANT_MISMATCH',
        message: 'Cart items must belong to one restaurant.',
      });
    if (cart.items.some((item) => item.dish.isAvailable === false))
      availabilityRejections.push({
        code: 'DISH_UNAVAILABLE',
        message: 'At least one cart dish is unavailable.',
      });
    const subtotalCents = cart.items.reduce(
      (sum, item) => sum + item.dish.priceCents * item.quantity,
      0,
    );
    const fee = restaurant.deliveryFeeCents;
    const feeError = validateDeliveryFeeCents(fee);
    const validFeeCents = feeError === null ? fee : null;
    const safety = evaluateCartSafety(
      cart.items.map((item) => ({ dish: dishSafetyInput(item.dish), quantity: item.quantity })),
      {
        diet: profile?.diet ?? null,
        allergens: profile?.allergens ?? [],
        defaultBudgetCents: profile?.defaultBudgetCents ?? null,
      },
      { additionalChargesCents: validFeeCents ?? 0 },
    );
    const rejections: Array<SafetyRejection | { code: string; message: string }> = [
      ...availabilityRejections,
      ...safety.rejections,
    ];
    if (feeError)
      rejections.push({
        code: feeError,
        message:
          feeError === 'DELIVERY_FEE_UNAVAILABLE'
            ? 'The restaurant delivery fee is not configured; the order total cannot be confirmed.'
            : 'The configured restaurant delivery fee is invalid; the order total cannot be confirmed.',
      });
    if (restaurant.minimumOrderCents !== null && subtotalCents < restaurant.minimumOrderCents) {
      rejections.push({
        code: 'MINIMUM_ORDER_NOT_MET',
        message: 'The cart subtotal is below the restaurant minimum order.',
      });
    }
    const preparationTimes = cart.items.map((item) => item.dish.preparationTimeMins);
    const deliveryEtaMinutes = preparationTimes.every(
      (minutes): minutes is number => minutes !== null,
    )
      ? estimateEtaMinutes(restaurant, address, Math.max(...preparationTimes))
      : null;
    const items = cart.items.map((item) => ({
      dishId: item.dishId,
      name: item.dish.name,
      quantity: item.quantity,
      unitPriceCents: item.dish.priceCents,
      lineTotalCents: item.dish.priceCents * item.quantity,
    }));
    return {
      cart,
      profile,
      address,
      restaurant,
      items,
      subtotalCents,
      deliveryFeeCents: validFeeCents,
      totalCents: validFeeCents === null ? null : subtotalCents + validFeeCents,
      deliveryEtaMinutes,
      safety,
      rejections,
    };
  }

  async previewOrder(userId: string, addressId?: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const active = await tx.cart.findFirst({ where: { userId, status: 'ACTIVE' } });
        if (!active) throw new CommerceError('CART_EMPTY', 409, 'The active cart is empty.');
        await this.touchCart(tx, active.id, userId);
        const preview = await this.loadPreviewData(tx, userId, addressId);
        const fatal = preview.rejections.filter((item) => item.code !== 'CONFIRMATION_REQUIRED');
        if (fatal.length > 0 || preview.totalCents === null) {
          return {
            ...this.previewSummary(preview),
            placeable: false,
            confirmationId: null,
            highValueConfirmationToken: null,
          };
        }
        const confirmationId = randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + checkoutTtlMs);
        const requiresHighValue = preview.safety.requiresConfirmation;
        let highValueConfirmationToken: string | null = null;
        let highValueTokenHash: string | null = null;
        if (requiresHighValue) {
          highValueConfirmationToken = randomBytes(32).toString('base64url');
          highValueTokenHash = tokenHash(highValueConfirmationToken);
          await tx.safetyConfirmation.create({
            data: {
              userId,
              tokenHash: highValueTokenHash,
              cartHash: cartHash(preview.items),
              totalCents: preview.totalCents,
              expiresAt,
            },
          });
        }
        await tx.checkoutConfirmation.create({
          data: {
            userId,
            cartId: preview.cart.id,
            addressId: preview.address.id,
            addressHash: deliveryAddressHash(preview.address),
            tokenHash: tokenHash(confirmationId),
            cartHash: cartHash(preview.items),
            totalCents: preview.totalCents,
            requiresHighValue,
            ...(highValueTokenHash ? { highValueTokenHash } : {}),
            expiresAt,
          },
        });
        return {
          ...this.previewSummary(preview),
          placeable: !requiresHighValue,
          requiresHighValueConfirmation: requiresHighValue,
          confirmationId,
          highValueConfirmationToken,
          confirmationExpiresAt: expiresAt,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  private previewSummary(preview: Awaited<ReturnType<CommerceService['loadPreviewData']>>) {
    return {
      items: preview.items,
      restaurant: {
        id: preview.restaurant.id,
        name: preview.restaurant.name,
        city: preview.restaurant.city,
        isOpen: preview.restaurant.isOpen,
      },
      deliveryAddress: {
        id: preview.address.id,
        line1: preview.address.line1,
        line2: preview.address.line2,
        city: preview.address.city,
        region: preview.address.region,
        postalCode: preview.address.postalCode,
        countryCode: preview.address.countryCode,
      },
      subtotalCents: preview.subtotalCents,
      deliveryFeeCents: preview.deliveryFeeCents,
      totalCents: preview.totalCents,
      deliveryEtaMinutes: preview.deliveryEtaMinutes,
      rejections: preview.rejections,
    };
  }

  async placeOrder(
    userId: string,
    input: { confirmationId: string; highValueConfirmationToken?: string; idempotencyKey: string },
  ) {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const confirmation = await tx.checkoutConfirmation.findUnique({
            where: { tokenHash: tokenHash(input.confirmationId) },
          });
          if (
            !confirmation ||
            confirmation.userId !== userId ||
            confirmation.consumedAt ||
            confirmation.expiresAt.getTime() <= Date.now()
          ) {
            throw new CommerceError(
              'CONFIRMATION_INVALID',
              409,
              'The checkout confirmation is forged, expired, used, or belongs to another user.',
            );
          }
          const locked = await tx.cart.updateMany({
            where: { id: confirmation.cartId, userId, status: 'ACTIVE' },
            data: { updatedAt: new Date() },
          });
          if (locked.count !== 1)
            throw new CommerceError('CART_CHANGED', 409, 'The confirmed cart is no longer active.');
          const preview = await this.loadPreviewData(tx, userId, confirmation.addressId);
          const currentHash = cartHash(preview.items);
          if (
            preview.cart.id !== confirmation.cartId ||
            currentHash !== confirmation.cartHash ||
            preview.totalCents !== confirmation.totalCents ||
            deliveryAddressHash(preview.address) !== confirmation.addressHash
          ) {
            throw new CommerceError(
              'CONFIRMATION_STALE',
              409,
              'The cart, prices, or total changed after preview.',
            );
          }
          const fatal = preview.rejections.filter((item) => item.code !== 'CONFIRMATION_REQUIRED');
          if (fatal.length > 0 || preview.totalCents === null) {
            throw new CommerceError(
              fatal[0]?.code ?? 'ORDER_NOT_ALLOWED',
              422,
              fatal[0]?.message ?? 'The order cannot be placed.',
            );
          }
          if (confirmation.requiresHighValue) {
            if (
              !input.highValueConfirmationToken ||
              tokenHash(input.highValueConfirmationToken) !== confirmation.highValueTokenHash
            ) {
              throw new CommerceError(
                'HIGH_VALUE_CONFIRMATION_REQUIRED',
                409,
                'A separate high-value confirmation is required.',
              );
            }
            const highValue = await tx.safetyConfirmation.findUnique({
              where: { tokenHash: tokenHash(input.highValueConfirmationToken) },
            });
            if (
              !highValue ||
              highValue.userId !== userId ||
              highValue.usedAt ||
              highValue.expiresAt.getTime() <= Date.now() ||
              highValue.cartHash !== confirmation.cartHash ||
              highValue.totalCents !== confirmation.totalCents
            ) {
              throw new CommerceError(
                'HIGH_VALUE_CONFIRMATION_INVALID',
                409,
                'The high-value confirmation is invalid, expired, used, or does not match this order.',
              );
            }
            const consumedSafety = await tx.safetyConfirmation.updateMany({
              where: { id: highValue.id, userId, usedAt: null, expiresAt: { gt: new Date() } },
              data: { usedAt: new Date() },
            });
            if (consumedSafety.count !== 1)
              throw new CommerceError(
                'HIGH_VALUE_CONFIRMATION_INVALID',
                409,
                'The high-value confirmation was already used.',
              );
          } else if (input.highValueConfirmationToken) {
            throw new CommerceError(
              'UNEXPECTED_HIGH_VALUE_CONFIRMATION',
              400,
              'This order does not require high-value confirmation.',
            );
          }
          const consumed = await tx.checkoutConfirmation.updateMany({
            where: { id: confirmation.id, userId, consumedAt: null, expiresAt: { gt: new Date() } },
            data: { consumedAt: new Date() },
          });
          if (consumed.count !== 1)
            throw new CommerceError(
              'CONFIRMATION_INVALID',
              409,
              'The checkout confirmation was already used.',
            );
          const order = await tx.order.create({
            data: {
              userId,
              addressId: preview.address.id,
              cartId: preview.cart.id,
              restaurantId: preview.restaurant.id,
              idempotencyKey: input.idempotencyKey,
              status: 'PLACED',
              subtotalCents: preview.subtotalCents,
              deliveryFeeCents: preview.deliveryFeeCents!,
              deliveryEtaMinutes: preview.deliveryEtaMinutes,
              totalCents: preview.totalCents,
              restaurantNameSnapshot: preview.restaurant.name,
              deliveryAddressSnapshot: {
                id: preview.address.id,
                label: preview.address.label,
                line1: preview.address.line1,
                line2: preview.address.line2,
                city: preview.address.city,
                region: preview.address.region,
                postalCode: preview.address.postalCode,
                countryCode: preview.address.countryCode,
                latitude: preview.address.latitude,
                longitude: preview.address.longitude,
              },
              items: {
                create: preview.items.map((item) => ({
                  dishId: item.dishId,
                  quantity: item.quantity,
                  unitPriceCents: item.unitPriceCents,
                  dishNameSnapshot: item.name,
                })),
              },
              statusHistory: { create: { status: 'PLACED', note: 'Order placed.' } },
            },
            include: { items: true, statusHistory: { orderBy: { createdAt: 'asc' } } },
          });
          const checkedOut = await tx.cart.updateMany({
            where: { id: preview.cart.id, userId, status: 'ACTIVE' },
            data: { status: 'CHECKED_OUT' },
          });
          if (checkedOut.count !== 1)
            throw new CommerceError(
              'CART_CHANGED',
              409,
              'The cart was changed during order placement.',
            );
          return order;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      if (error instanceof CommerceError) throw error;
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2002' || error.code === 'P2034')
      ) {
        throw new CommerceError(
          'ORDER_ALREADY_PLACED',
          409,
          'The checkout was already consumed or another order attempt won.',
        );
      }
      throw error;
    }
  }

  async listOrders(userId: string, limit: number, offset: number) {
    const [items, total] = await Promise.all([
      this.prisma.order.findMany({
        where: { userId },
        orderBy: { placedAt: 'desc' },
        take: limit,
        skip: offset,
        include: { items: true },
      }),
      this.prisma.order.count({ where: { userId } }),
    ]);
    return { items, total };
  }

  async getOrder(userId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: { items: true, statusHistory: { orderBy: { createdAt: 'asc' } } },
    });
    if (!order) throw new CommerceError('ORDER_NOT_FOUND', 404, 'Order not found.');
    return order;
  }

  async cancelOrder(userId: string, orderId: string) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.order.updateMany({
        where: { id: orderId, userId, status: { in: ['PLACED', 'ACCEPTED', 'PREPARING'] } },
        data: { status: 'CANCELLED' },
      });
      if (updated.count !== 1) {
        const owned = await tx.order.findFirst({
          where: { id: orderId, userId },
          select: { id: true },
        });
        if (!owned) throw new CommerceError('ORDER_NOT_FOUND', 404, 'Order not found.');
        throw new CommerceError(
          'ORDER_NOT_CANCELLABLE',
          409,
          'This order can no longer be cancelled.',
        );
      }
      await tx.orderStatusHistory.create({
        data: { orderId, status: 'CANCELLED', note: 'Cancelled by the customer.' },
      });
      return tx.order.findFirstOrThrow({
        where: { id: orderId, userId },
        include: { items: true, statusHistory: { orderBy: { createdAt: 'asc' } } },
      });
    });
  }

  async getSimulatedStatus(userId: string, orderId: string, now = new Date()) {
    const order = await this.getOrder(userId, orderId);
    if (order.status !== 'CANCELLED' && order.status !== 'DELIVERED') {
      const elapsed = Math.max(0, now.getTime() - order.placedAt.getTime());
      const targetIndex = Math.min(orderStatuses.length - 1, Math.floor(elapsed / simulatorStepMs));
      const currentIndex = orderStatuses.indexOf(order.status as ActiveStatus);
      for (let index = currentIndex + 1; index <= targetIndex; index += 1) {
        const status = orderStatuses[index]!;
        const expectedStatus = orderStatuses[index - 1];
        if (!expectedStatus) continue;
        await this.prisma.$transaction(async (tx) => {
          const changed = await tx.order.updateMany({
            where: { id: orderId, userId, status: expectedStatus },
            data: { status, ...(status === 'DELIVERED' ? { deliveredAt: now } : {}) },
          });
          if (changed.count === 1) {
            await tx.orderStatusHistory.create({
              data: { orderId, status, note: 'Deterministic local delivery simulator.' },
            });
          }
        });
      }
    }
    const current = await this.getOrder(userId, orderId);
    return {
      orderId,
      status: current.status,
      simulated: true,
      statusHistory: current.statusHistory,
    };
  }
}
