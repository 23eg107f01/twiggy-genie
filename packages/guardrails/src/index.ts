import { z } from 'zod';
const EnvironmentSchema=z.object({NODE_ENV:z.enum(['development','test','production']).default('development'),LOG_LEVEL:z.enum(['debug','info','warn','error']).default('info'),DATABASE_URL:z.string().url().optional(),LLM_PROVIDER:z.enum(['openai','anthropic','google']).default('openai'),LLM_MODEL:z.string().min(1).default('gpt-4o-mini'),OPENAI_API_KEY:z.string().optional(),ANTHROPIC_API_KEY:z.string().optional(),GOOGLE_GENERATIVE_AI_API_KEY:z.string().optional()});
export function parseEnvironment(input:NodeJS.ProcessEnv=process.env){return EnvironmentSchema.parse(input)}
export function redactSecrets(fields:Record<string,unknown>):Record<string,unknown>{return Object.fromEntries(Object.entries(fields).map(([key,value])=>/secret|password|token|api.?key|authorization/i.test(key)?[key,'[REDACTED]']:[key,value]))}

export type DietaryPreference = 'veg' | 'nonveg' | 'jain' | 'eggetarian';

export type DishSafetyInput = {
  id?: string;
  name?: string;
  vegType?: 'veg' | 'egg' | 'nonveg' | null;
  isVegetarian?: boolean | null;
  isJainFriendly?: boolean | null;
  allergens?: readonly string[] | null;
  allergenMetadataKnown?: boolean;
  ingredients?: readonly string[] | null;
  ingredientMetadataKnown?: boolean;
  priceCents?: number;
};

export type SafetyRejection = {
  code: 'DIETARY_MISMATCH' | 'DIETARY_UNVERIFIED' | 'ALLERGEN_PRESENT' | 'ALLERGENS_UNVERIFIED' | 'BUDGET_EXCEEDED' | 'CONFIRMATION_REQUIRED' | 'INVALID_PRICE' | 'INVALID_QUANTITY';
  message: string;
  dishId?: string;
  allergen?: string;
};

export type DietaryAllergenProfile = {
  diet?: DietaryPreference | null;
  allergens?: readonly string[] | null;
  defaultBudgetCents?: number | null;
};

const allergenAliases: Record<string, string> = {
  dairy: 'dairy', milk: 'dairy', lactose: 'dairy', casein: 'dairy', whey: 'dairy', ghee: 'dairy', butter: 'dairy', cheese: 'dairy',
  peanut: 'peanut', peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  'tree nut': 'tree_nut', 'tree nuts': 'tree_nut', treenut: 'tree_nut', treenuts: 'tree_nut', almond: 'tree_nut', almonds: 'tree_nut', walnut: 'tree_nut', walnuts: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut', pistachio: 'tree_nut', pistachios: 'tree_nut', pecan: 'tree_nut', pecans: 'tree_nut', hazelnut: 'tree_nut', hazelnuts: 'tree_nut',
  egg: 'egg', eggs: 'egg', albumin: 'egg',
  gluten: 'gluten', wheat: 'gluten', barley: 'gluten', rye: 'gluten',
  soy: 'soy', soya: 'soy', soybean: 'soy', soybeans: 'soy',
  shellfish: 'shellfish', shrimp: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', crab: 'shellfish', lobster: 'shellfish', oyster: 'shellfish', mussel: 'shellfish',
};

function normalizedWords(value: string): string {
  return value.toLowerCase().trim().replace(/[_-]+/g, ' ').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ');
}

function canonicalAllergen(value: string): string {
  const words = normalizedWords(value);
  return allergenAliases[words] ?? words.replace(/ /g, '_');
}

function ingredientAllergens(ingredients: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const ingredient of ingredients) {
    const words = normalizedWords(ingredient);
    for (const [alias, canonical] of Object.entries(allergenAliases)) {
      if (new RegExp(`(^| )${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`, 'i').test(words)) found.add(canonical);
    }
  }
  return found;
}

export function evaluateDishSafety(dish: DishSafetyInput, profile: DietaryAllergenProfile): SafetyRejection[] {
  const rejections: SafetyRejection[] = [];
  const dishId = dish.id;
  const add = (entry: Omit<SafetyRejection, 'dishId'>) => rejections.push({ ...entry, ...(dishId ? { dishId } : {}) });
  const type = dish.vegType ?? (dish.isVegetarian === true ? 'veg' : dish.isVegetarian === false ? null : null);

  if (profile.diet === 'veg') {
    if (type === 'nonveg' || type === 'egg') add({ code: 'DIETARY_MISMATCH', message: 'The dish is not vegetarian.' });
    else if (type !== 'veg') add({ code: 'DIETARY_UNVERIFIED', message: 'Vegetarian classification is missing or ambiguous.' });
  } else if (profile.diet === 'eggetarian') {
    if (type === 'nonveg') add({ code: 'DIETARY_MISMATCH', message: 'The dish contains non-vegetarian food.' });
    else if (type !== 'veg' && type !== 'egg') add({ code: 'DIETARY_UNVERIFIED', message: 'Dietary classification is missing or ambiguous.' });
  } else if (profile.diet === 'nonveg') {
    if (type !== 'veg' && type !== 'egg' && type !== 'nonveg') add({ code: 'DIETARY_UNVERIFIED', message: 'Dietary classification is missing or ambiguous.' });
  } else if (profile.diet === 'jain') {
    if (type === 'nonveg' || type === 'egg' || dish.isJainFriendly === false) {
      add({ code: 'DIETARY_MISMATCH', message: 'The dish is not classified as Jain-friendly.' });
    } else if (type !== 'veg' || dish.isJainFriendly !== true) {
      add({ code: 'DIETARY_UNVERIFIED', message: 'Jain suitability is missing or ambiguous.' });
    }
  }

  const restricted = (profile.allergens ?? []).map(canonicalAllergen).filter(Boolean);
  if (restricted.length > 0) {
    const allergenKnown = dish.allergenMetadataKnown ?? Array.isArray(dish.allergens);
    const ingredientKnown = dish.ingredientMetadataKnown ?? Array.isArray(dish.ingredients);
    if (!allergenKnown && !ingredientKnown) {
      add({ code: 'ALLERGENS_UNVERIFIED', message: 'Allergen information is unavailable, so this dish cannot be cleared.' });
    } else {
      const present = new Set((allergenKnown ? dish.allergens ?? [] : []).map(canonicalAllergen));
      if (ingredientKnown) for (const item of ingredientAllergens(dish.ingredients ?? [])) present.add(item);
      for (const allergen of new Set(restricted)) {
        if (present.has(allergen)) add({ code: 'ALLERGEN_PRESENT', allergen, message: `The dish may contain ${allergen.replace(/_/g, ' ')}.` });
      }
    }
  }
  return rejections;
}

export type CartSafetyItem = { dish: DishSafetyInput; quantity: number };

export function evaluateCartSafety(
  items: readonly CartSafetyItem[],
  profile: DietaryAllergenProfile,
  options: { additionalChargesCents?: number } = {},
): { allowed: boolean; totalCents: number; requiresConfirmation: boolean; rejections: SafetyRejection[] } {
  const rejections: SafetyRejection[] = [];
  let totalCents = 0;
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      rejections.push({ code: 'INVALID_QUANTITY', message: 'Quantity must be an integer from 1 to 99.', ...(item.dish.id ? { dishId: item.dish.id } : {}) });
      continue;
    }
    rejections.push(...evaluateDishSafety(item.dish, profile));
    const priceCents = item.dish.priceCents;
    if (!Number.isSafeInteger(priceCents) || priceCents! < 0) {
      rejections.push({ code: 'INVALID_PRICE', message: 'A valid server-side dish price is required.', ...(item.dish.id ? { dishId: item.dish.id } : {}) });
      continue;
    }
    totalCents += priceCents! * item.quantity;
  }
  const additionalChargesCents = options.additionalChargesCents ?? 0;
  if (!Number.isSafeInteger(additionalChargesCents) || additionalChargesCents < 0) {
    rejections.push({ code: 'INVALID_PRICE', message: 'Server-side additional charges are invalid.' });
  } else {
    totalCents += additionalChargesCents;
  }
  if (!Number.isSafeInteger(totalCents)) {
    rejections.push({ code: 'INVALID_PRICE', message: 'The server-calculated total is invalid.' });
    totalCents = 0;
  }
  if (profile.defaultBudgetCents !== null && profile.defaultBudgetCents !== undefined && totalCents > profile.defaultBudgetCents) {
    rejections.push({ code: 'BUDGET_EXCEEDED', message: 'The server-calculated total exceeds the user default budget.' });
  }
  const requiresConfirmation = totalCents > 200_000;
  if (requiresConfirmation) rejections.push({ code: 'CONFIRMATION_REQUIRED', message: 'Explicit additional confirmation is required for totals above ₹2,000.' });
  return { allowed: rejections.length === 0, totalCents, requiresConfirmation, rejections };
}
