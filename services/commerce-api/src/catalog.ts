import { createPrismaClient } from '@twiggy-genie/database';
import type { Prisma } from '@twiggy-genie/database';

export interface RestaurantSummary {
  id: string;
  name: string;
  description: string | null;
  cuisine: string[];
  city: string;
  latitude: number | null;
  longitude: number | null;
  rating: number | null;
  isOpen: boolean | null;
  openingTime: string | null;
  closingTime: string | null;
  priceBand: number | null;
  dishCount: number;
}

export interface DishSummary {
  id: string;
  restaurantId: string;
  name: string;
  description: string | null;
  priceCents: number;
  currency: string;
  isVegetarian: boolean | null;
  vegType: 'veg' | 'egg' | 'nonveg' | null;
  isJainFriendly: boolean | null;
  spiceLevel: number | null;
  allergens: string[];
  preparationTimeMins: number | null;
  rating: number | null;
  isAvailable: boolean | null;
}

export interface RestaurantFilters {
  city?: string;
  cuisine?: string;
  isOpen?: boolean;
}

export interface DishFilters {
  vegetarian?: boolean;
  jainFriendly?: boolean;
  excludeAllergens: string[];
}

export interface PageRequest {
  limit: number;
  offset: number;
}

export interface CatalogRepository {
  listRestaurants(
    filters: RestaurantFilters,
    page: PageRequest,
  ): Promise<{ items: RestaurantSummary[]; total: number }>;
  getRestaurant(id: string): Promise<RestaurantSummary | null>;
  listDishes(
    restaurantId: string,
    filters: DishFilters,
    page: PageRequest,
  ): Promise<{ items: DishSummary[]; total: number }>;
}

export function createPrismaCatalogRepository(client = createPrismaClient()): CatalogRepository {
  return {
    async listRestaurants(filters, page) {
      const where: Prisma.RestaurantWhereInput = {};
      if (filters.city) where.city = { equals: filters.city, mode: 'insensitive' };
      if (filters.cuisine) where.cuisine = { has: filters.cuisine };
      if (filters.isOpen !== undefined) where.isOpen = filters.isOpen;
      const [rows, total] = await Promise.all([
        client.restaurant.findMany({
          where,
          skip: page.offset,
          take: page.limit,
          orderBy: [{ city: 'asc' }, { name: 'asc' }],
          select: {
            id: true,
            name: true,
            description: true,
            cuisine: true,
            city: true,
            latitude: true,
            longitude: true,
            rating: true,
            isOpen: true,
            openingTime: true,
            closingTime: true,
            priceBand: true,
            _count: { select: { dishes: true } },
          },
        }),
        client.restaurant.count({ where }),
      ]);
      return {
        items: rows.map(({ _count, ...restaurant }) => ({
          ...restaurant,
          dishCount: _count.dishes,
        })),
        total,
      };
    },

    async getRestaurant(id) {
      const restaurant = await client.restaurant.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          description: true,
          cuisine: true,
          city: true,
          latitude: true,
          longitude: true,
          rating: true,
          isOpen: true,
          openingTime: true,
          closingTime: true,
          priceBand: true,
          _count: { select: { dishes: true } },
        },
      });
      if (!restaurant) return null;
      const { _count, ...details } = restaurant;
      return { ...details, dishCount: _count.dishes };
    },

    async listDishes(restaurantId, filters, page) {
      const where: Prisma.DishWhereInput = { restaurantId };
      if (filters.vegetarian !== undefined) where.isVegetarian = filters.vegetarian;
      if (filters.jainFriendly !== undefined) where.isJainFriendly = filters.jainFriendly;
      if (filters.excludeAllergens.length > 0) {
        where.NOT = { allergens: { hasSome: filters.excludeAllergens } };
      }
      const [items, total] = await Promise.all([
        client.dish.findMany({
          where,
          skip: page.offset,
          take: page.limit,
          orderBy: { name: 'asc' },
          select: {
            id: true,
            restaurantId: true,
            name: true,
            description: true,
            priceCents: true,
            currency: true,
            isVegetarian: true,
            vegType: true,
            isJainFriendly: true,
            spiceLevel: true,
            allergens: true,
            preparationTimeMins: true,
            rating: true,
            isAvailable: true,
          },
        }),
        client.dish.count({ where }),
      ]);
      return { items, total };
    },
  };
}
