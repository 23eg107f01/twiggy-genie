import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RestaurantRecord {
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
  sourceAttributes: Record<string, unknown>;
}

export interface DishRecord {
  id: string;
  restaurantId: string;
  name: string;
  description: null;
  priceCents: number;
  currency: 'INR';
  isVegetarian: boolean;
  vegType: 'veg' | 'egg' | 'nonveg';
  isJainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  preparationTimeMins: number;
  rating: number;
  sourceAttributes: Record<string, unknown>;
}

export interface RowIssue {
  file: string;
  row: number;
  id: string | null;
  errors: string[];
}

export interface DatasetReport {
  generatedAt: string;
  expected: { restaurants: number; dishes: number; intents: number };
  files: Record<string, { rows: number; duplicateIds: number }>;
  counts: { restaurants: number; dishes: number; intents: number };
  invalidRows: RowIssue[];
  sourceMismatches: string[];
  passed: boolean;
}

export interface ParsedDataset {
  restaurants: RestaurantRecord[];
  dishes: DishRecord[];
  intents: unknown[];
  report: DatasetReport;
}

const expected = { restaurants: 120, dishes: 3000, intents: 40 };

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += char;
  }
  if (quoted) throw new Error('CSV has an unterminated quoted field.');
  if (field.length > 0 || row.length > 0) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

function readCsvRecords(text: string): Record<string, string>[] {
  const [header, ...rows] = csvRows(text);
  if (!header || header.some((key) => key.length === 0) || new Set(header).size !== header.length) {
    throw new Error('CSV header is missing, blank, or contains duplicate column names.');
  }
  return rows.filter((row) => !(row.length === 1 && row[0] === '')).map((values, index) => {
    if (values.length !== header.length) throw new Error(`CSV record ${index + 2} has ${values.length} columns; expected ${header.length}.`);
    return Object.fromEntries(header.map((key, i) => [key, values[i] ?? '']));
  });
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function booleanValue(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (/^(true|1)$/i.test(value.trim())) return true;
    if (/^(false|0)$/i.test(value.trim())) return false;
  }
  return null;
}

function stringList(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.every((item) => typeof item === 'string') ? value.map((item) => item.trim()).filter(Boolean) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try { return stringList(JSON.parse(trimmed) as unknown); } catch { return null; }
  }
  return trimmed.split(';').map((part) => part.trim()).filter(Boolean);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function restaurant(value: unknown): { data?: RestaurantRecord; errors: string[] } {
  const errors: string[] = [];
  if (!record(value)) return { errors: ['row must be an object'] };
  const id = stringValue(value['id']);
  const name = stringValue(value['name']);
  const city = stringValue(value['city']);
  const cuisine = stringList(value['cuisine']);
  const latitude = numberValue(value['lat']);
  const longitude = numberValue(value['lng']);
  const rating = numberValue(value['rating']);
  const isOpen = booleanValue(value['is_open']);
  const priceBand = numberValue(value['price_band']);
  const hours = stringValue(value['open_hours']);
  const description = value['description'] === null || value['description'] === undefined ? null : stringValue(value['description']);
  if (!id) errors.push('id is required');
  if (!name) errors.push('name is required');
  if (!city) errors.push('city is required');
  if (!cuisine?.length) errors.push('cuisine must contain at least one value');
  if (latitude === null || latitude < -90 || latitude > 90) errors.push('lat must be between -90 and 90');
  if (longitude === null || longitude < -180 || longitude > 180) errors.push('lng must be between -180 and 180');
  if (rating === null || rating < 0 || rating > 5) errors.push('rating must be between 0 and 5');
  if (isOpen === null) errors.push('is_open must be a boolean');
  if (!Number.isInteger(priceBand) || priceBand! < 1 || priceBand! > 4) errors.push('price_band must be an integer from 1 to 4');
  if (!hours || !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(hours)) errors.push('open_hours must use HH:MM-HH:MM');
  if (value['description'] !== null && value['description'] !== undefined && description === null) errors.push('description must be a string or null');
  if (errors.length) return { errors };
  const [openingTime, closingTime] = hours!.split('-');
  return { errors, data: { id: id!, name: name!, city: city!, cuisine: cuisine!, latitude, longitude, rating, isOpen, openingTime: openingTime!, closingTime: closingTime!, priceBand, description, sourceAttributes: value } };
}

function dish(value: unknown): { data?: DishRecord; errors: string[] } {
  const errors: string[] = [];
  if (!record(value)) return { errors: ['row must be an object'] };
  const id = stringValue(value['id']);
  const restaurantId = stringValue(value['restaurant_id']);
  const name = stringValue(value['name']);
  const vegType = stringValue(value['veg_type']);
  const jainFriendly = booleanValue(value['jain_friendly']);
  const spiceLevel = numberValue(value['spice_level']);
  const allergens = stringList(value['allergens']);
  const price = numberValue(value['price']);
  const preparationTime = numberValue(value['prep_minutes']);
  const rating = numberValue(value['rating']);
  if (!id) errors.push('id is required');
  if (!restaurantId) errors.push('restaurant_id is required');
  if (!name) errors.push('name is required');
  if (vegType !== 'veg' && vegType !== 'egg' && vegType !== 'nonveg') errors.push('veg_type must be veg, egg, or nonveg');
  if (jainFriendly === null) errors.push('jain_friendly must be a boolean');
  if (!Number.isInteger(spiceLevel) || spiceLevel! < 0 || spiceLevel! > 5) errors.push('spice_level must be an integer from 0 to 5');
  if (allergens === null) errors.push('allergens must be a string array or semicolon-separated string');
  if (price === null || price <= 0 || !Number.isInteger(price * 100)) errors.push('price must be a positive rupee amount with at most two decimals');
  if (!Number.isInteger(preparationTime) || preparationTime! <= 0) errors.push('prep_minutes must be a positive integer');
  if (rating === null || rating < 0 || rating > 5) errors.push('rating must be between 0 and 5');
  if (errors.length) return { errors };
  return { errors, data: { id: id!, restaurantId: restaurantId!, name: name!, description: null, priceCents: Math.round(price! * 100), currency: 'INR', isVegetarian: vegType === 'veg', vegType: vegType as DishRecord['vegType'], isJainFriendly: jainFriendly!, spiceLevel: spiceLevel!, allergens: allergens!, preparationTimeMins: preparationTime!, rating: rating!, sourceAttributes: value } };
}

export async function parseDataset(dataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../data')): Promise<ParsedDataset> {
  const invalidRows: RowIssue[] = [];
  const sourceMismatches: string[] = [];
  const files: DatasetReport['files'] = {};
  const parseFile = async (file: string, kind: 'restaurant' | 'dish') => {
    const jsonPath = resolve(dataDir, `${file}.json`);
    const csvPath = resolve(dataDir, `${file}.csv`);
    const jsonData: unknown = JSON.parse(await readFile(jsonPath, 'utf8'));
    const csvData = readCsvRecords(await readFile(csvPath, 'utf8'));
    if (!Array.isArray(jsonData)) throw new Error(`${file}.json must contain a top-level array.`);
    const normalize = kind === 'restaurant' ? restaurant : dish;
    const jsonRows: Array<RestaurantRecord | DishRecord> = [];
    const csvRowsNormalized: Array<RestaurantRecord | DishRecord> = [];
    const jsonIds = new Map<string, number>();
    const csvIds = new Map<string, number>();
    let jsonDuplicates = 0;
    let csvDuplicates = 0;
    for (const [i, raw] of jsonData.entries()) {
      const result = normalize(raw);
      if (result.errors.length || !result.data) invalidRows.push({ file: `${file}.json`, row: i + 1, id: record(raw) ? stringValue(raw['id']) : null, errors: result.errors });
      else {
        const id = result.data.id;
        if (jsonIds.has(id)) { jsonDuplicates += 1; invalidRows.push({ file: `${file}.json`, row: i + 1, id, errors: [`duplicate id ${id}`] }); }
        else { jsonIds.set(id, i + 1); jsonRows.push(result.data); }
      }
    }
    for (const [i, raw] of csvData.entries()) {
      const result = normalize(raw);
      if (result.errors.length || !result.data) invalidRows.push({ file: `${file}.csv`, row: i + 2, id: stringValue(raw['id']), errors: result.errors });
      else {
        const id = result.data.id;
        if (csvIds.has(id)) { csvDuplicates += 1; invalidRows.push({ file: `${file}.csv`, row: i + 2, id, errors: [`duplicate id ${id}`] }); }
        else { csvIds.set(id, i + 2); csvRowsNormalized.push(result.data); }
      }
    }
    const jsonById = new Map(jsonRows.map((item) => [item.id, item]));
    const csvById = new Map(csvRowsNormalized.map((item) => [item.id, item]));
    for (const id of new Set([...jsonById.keys(), ...csvById.keys()])) {
      const left = jsonById.get(id);
      const right = csvById.get(id);
      const comparable = (value: RestaurantRecord | DishRecord | undefined) => value ? JSON.stringify(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'sourceAttributes'))) : null;
      if (!left || !right || comparable(left) !== comparable(right)) sourceMismatches.push(`${file} source mismatch for ${id}`);
    }
    files[`${file}.json`] = { rows: jsonData.length, duplicateIds: jsonDuplicates };
    files[`${file}.csv`] = { rows: csvData.length, duplicateIds: csvDuplicates };
    return jsonRows;
  };

  const restaurants = await parseFile('restaurants', 'restaurant') as RestaurantRecord[];
  const dishes = await parseFile('dishes', 'dish') as DishRecord[];
  const intents: unknown = JSON.parse(await readFile(resolve(dataDir, 'intents.json'), 'utf8'));
  if (!Array.isArray(intents)) throw new Error('intents.json must contain a top-level array.');
  files['intents.json'] = { rows: intents.length, duplicateIds: 0 };
  const intentIds = new Set<number>();
  let duplicateIntentIds = 0;
  for (const [i, item] of intents.entries()) {
    if (!record(item) || typeof item['id'] !== 'number' || !record(item['profile']) || typeof item['text'] !== 'string' || !record(item['expect'])) {
      invalidRows.push({ file: 'intents.json', row: i + 1, id: record(item) && typeof item['id'] === 'number' ? String(item['id']) : null, errors: ['intent must have numeric id, profile object, text, and expect object'] });
    } else if (intentIds.has(item['id'] as number)) {
      duplicateIntentIds += 1;
      invalidRows.push({ file: 'intents.json', row: i + 1, id: String(item['id']), errors: [`duplicate id ${String(item['id'])}`] });
    } else {
      intentIds.add(item['id'] as number);
    }
  }
  files['intents.json'] = { rows: intents.length, duplicateIds: duplicateIntentIds };
  const restaurantIds = new Set(restaurants.map((item) => item.id));
  for (const item of dishes) if (!restaurantIds.has(item.restaurantId)) invalidRows.push({ file: 'dishes.json', row: -1, id: item.id, errors: [`restaurant_id ${item.restaurantId} does not exist`] });
  const report: DatasetReport = {
    generatedAt: new Date().toISOString(), expected,
    files, counts: { restaurants: restaurants.length, dishes: dishes.length, intents: intents.length },
    invalidRows, sourceMismatches,
    passed: restaurants.length === expected.restaurants && dishes.length === expected.dishes && intents.length === expected.intents && invalidRows.length === 0 && sourceMismatches.length === 0,
  };
  return { restaurants, dishes, intents, report };
}
