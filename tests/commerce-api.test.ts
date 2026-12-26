import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createCommerceApp } from '../services/commerce-api/src/app.js';
import type {
  CatalogRepository,
  DishSummary,
  RestaurantSummary,
} from '../services/commerce-api/src/catalog.js';

const restaurant: RestaurantSummary = {
  id: 'R001',
  name: 'Chaat Hub',
  description: 'South Indian favourites.',
  cuisine: ['South Indian'],
  city: 'Bengaluru',
  latitude: 13.04,
  longitude: 77.61,
  rating: 4.7,
  isOpen: true,
  openingTime: '10:00',
  closingTime: '23:00',
  priceBand: 2,
  dishCount: 1,
};

const dish: DishSummary = {
  id: 'D0001',
  restaurantId: 'R001',
  name: 'Masala Dosa',
  description: null,
  priceCents: 34300,
  currency: 'INR',
  isVegetarian: true,
  vegType: 'veg',
  isJainFriendly: false,
  spiceLevel: 4,
  allergens: [],
  preparationTimeMins: 10,
  rating: 4.1,
  isAvailable: null,
};

async function fetchFromApp(app: ReturnType<typeof createCommerceApp>, path: string) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  try {
    return await fetch(`http://127.0.0.1:${address.port}${path}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

describe('commerce catalog API', () => {
  it('lists restaurants with validated filters and pagination', async () => {
    const listRestaurants = vi.fn(async () => ({ items: [restaurant], total: 1 }));
    const repository: CatalogRepository = {
      listRestaurants,
      getRestaurant: vi.fn(async () => restaurant),
      listDishes: vi.fn(async () => ({ items: [dish], total: 1 })),
    };
    const response = await fetchFromApp(
      createCommerceApp(repository),
      '/restaurants?city=Bengaluru&cuisine=South%20Indian&isOpen=true&limit=3&offset=2',
    );
    const body = (await response.json()) as {
      data: RestaurantSummary[];
      pagination: { limit: number; offset: number; total: number };
    };

    expect(response.status).toBe(200);
    expect(body.data[0]?.id).toBe('R001');
    expect(body.pagination).toEqual({ limit: 3, offset: 2, total: 1 });
    expect(listRestaurants).toHaveBeenCalledWith(
      { city: 'Bengaluru', cuisine: 'South Indian', isOpen: true },
      { limit: 3, offset: 2 },
    );
  });

  it('returns a filtered restaurant menu and rejects invalid page input', async () => {
    const listDishes = vi.fn(async () => ({ items: [dish], total: 1 }));
    const repository: CatalogRepository = {
      listRestaurants: vi.fn(async () => ({ items: [restaurant], total: 1 })),
      getRestaurant: vi.fn(async (id) => (id === 'R001' ? restaurant : null)),
      listDishes,
    };
    const menuResponse = await fetchFromApp(
      createCommerceApp(repository),
      '/restaurants/R001/dishes?vegetarian=true&jainFriendly=true&excludeAllergens=peanut%2Cdairy',
    );
    const menu = (await menuResponse.json()) as { data: DishSummary[] };
    expect(menuResponse.status).toBe(200);
    expect(menu.data[0]?.id).toBe('D0001');
    expect(listDishes).toHaveBeenCalledWith(
      'R001',
      { vegetarian: true, jainFriendly: true, excludeAllergens: ['peanut', 'dairy'] },
      { limit: 25, offset: 0 },
    );

    const invalidResponse = await fetchFromApp(
      createCommerceApp(repository),
      '/restaurants?limit=500',
    );
    expect(invalidResponse.status).toBe(400);
  });

  it('returns not found for unknown restaurants and keeps health available', async () => {
    const repository: CatalogRepository = {
      listRestaurants: vi.fn(async () => ({ items: [], total: 0 })),
      getRestaurant: vi.fn(async () => null),
      listDishes: vi.fn(async () => ({ items: [], total: 0 })),
    };
    const missing = await fetchFromApp(createCommerceApp(repository), '/restaurants/no-such-id');
    const health = await fetchFromApp(createCommerceApp(repository), '/health');
    expect(missing.status).toBe(404);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ status: 'ok' });
  });
});
