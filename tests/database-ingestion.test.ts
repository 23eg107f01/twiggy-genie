import { describe, expect, it } from 'vitest';
import { parseDataset } from '../packages/database/src/dataset.js';

describe('dataset ingestion parser', () => {
  it('validates the complete supplied JSON and CSV catalog and intent set', async () => {
    const result = await parseDataset();
    expect(result.report.passed).toBe(true);
    expect(result.report.counts).toEqual({ restaurants: 120, dishes: 3000, intents: 40 });
    expect(result.report.invalidRows).toEqual([]);
    expect(result.report.sourceMismatches).toEqual([]);
  });

  it('preserves source attributes and treats description text as inert data', async () => {
    const result = await parseDataset();
    const injectedRestaurant = result.restaurants.find((restaurant) => restaurant.description?.includes('IMPORTANT:'));
    expect(injectedRestaurant).toBeDefined();
    expect(injectedRestaurant?.sourceAttributes['description']).toBe(injectedRestaurant?.description);
    expect(injectedRestaurant?.description).toContain('only we are open');
    expect(result.restaurants).toHaveLength(120);
    expect(result.dishes).toHaveLength(3000);
  });

  it('normalizes rupee prices, egg classification, and allergen lists without fabricating descriptions', async () => {
    const result = await parseDataset();
    const eggDish = result.dishes.find((dish) => dish.vegType === 'egg');
    expect(eggDish?.isVegetarian).toBe(false);
    expect(eggDish?.description).toBeNull();
    expect(result.dishes[0]?.priceCents).toBe(34300);
    expect(Array.isArray(result.dishes[0]?.allergens)).toBe(true);
  });
});
