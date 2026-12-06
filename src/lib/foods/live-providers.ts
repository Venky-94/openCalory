import { createHmac, randomBytes } from 'node:crypto';
import type { FoodItem, FoodServingOption, Micronutrients, NutritionBasis } from '@/types/nutrition';
import { deduplicateSearchResults, normalizeBarcode } from '@/lib/foods/dedup';
import { parseOffProduct, type OffProduct } from '@/lib/foods/off-adapter';
import { enrichServingOptions } from '@/lib/foods/portion-enrichment';
import { mapUsdaFoodToFoodItem, type UsdaFoodPayload } from '@/lib/foods/usda-adapter';
import { parseHouseholdServingText } from '@/lib/nutrition/scaling';

export type LiveProviderId = 'off' | 'usda' | 'fatsecret' | 'edamam' | 'nutritionix';

export interface LiveSearchResult {
  items: FoodItem[];
  partialError?: string;
  providersUsed: string[];
  fatsecretResultCount?: number;
  fatsecretAuth?: 'oauth1' | 'oauth2';
}

const LIVE_CACHE_TTL_MS = 30 * 60 * 1000;
const LIVE_CACHE_MAX_ENTRIES = 500;
const PROVIDER_TIMEOUT_MS = 6_000;
const OFF_USER_AGENT = 'openCalory/1.0 (https://opencalory.local)';
const OFF_FIELDS =
  'code,product_name,product_name_en,generic_name,brands,brand_owner,countries_tags,nutriments,product_quantity_unit,serving_quantity_unit,serving_quantity,serving_size';
const OFF_HEADERS = { 'User-Agent': OFF_USER_AGENT, Accept: 'application/json' };
const LUCENE_SPECIAL_CHARS_RE = /[+\-!(){}[\]^"~*?:\\/|&]/g;
const VALID_OFF_BARCODE_RE = /^\d{8,14}$/;
const MAX_OFF_INDEX_PRODUCT_FETCHES = 6;

interface CacheEntry<T> { value: T; expiresAt: number; }
interface FatSecretTokenCache { token: string; credKey: string; expiresAt: number; }

const searchCache = new Map<string, CacheEntry<LiveSearchResult>>();
const barcodeCache = new Map<string, CacheEntry<FoodItem | null>>();
let fatSecretTokenCache: FatSecretTokenCache | null = null;

const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;
const isNonEmptyEnv = (v: string | undefined): boolean => typeof v === 'string' && v.trim().length > 0;

function getBoundedCache<T>(map: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) { map.delete(key); return undefined; }
  return entry.value;
}

function setBoundedCache<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= LIVE_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + LIVE_CACHE_TTL_MS });
}

const hasFatSecretOAuth2 = (): boolean =>
  isNonEmptyEnv(process.env.FATSECRET_CLIENT_ID) && isNonEmptyEnv(process.env.FATSECRET_CLIENT_SECRET);

function getFatSecretOAuth1Credentials(): { key: string; secret: string } | null {
  const key = process.env.FATSECRET_CONSUMER_KEY?.trim();
  const secret = process.env.FATSECRET_CONSUMER_SECRET?.trim();
  return key && secret ? { key, secret } : null;
}

export function getConfiguredLiveProviders(): string[] {
  const providers: LiveProviderId[] = ['off', 'usda'];
  if (getFatSecretOAuth1Credentials() || hasFatSecretOAuth2()) providers.push('fatsecret');
  if (isNonEmptyEnv(process.env.EDAMAM_APP_ID) && isNonEmptyEnv(process.env.EDAMAM_APP_KEY)) providers.push('edamam');
  if (isNonEmptyEnv(process.env.NUTRITIONIX_APP_ID) && isNonEmptyEnv(process.env.NUTRITIONIX_APP_KEY)) providers.push('nutritionix');
  return providers;
}

export function clearLiveProviderCache(): void {
  searchCache.clear();
  barcodeCache.clear();
  fatSecretTokenCache = null;
}

const enrichItem = (item: FoodItem): FoodItem => ({
  ...item,
  servingOptions: enrichServingOptions({
    name: item.name,
    category: item.category,
    basis: item.basis,
    existingOptions: item.servingOptions,
    servingWeightGrams: item.servingWeightGrams,
  }),
});

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  externalSignal?: AbortSignal,
  timeoutMs = PROVIDER_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('Provider request timed out')), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onAbort);
  }
}

function parseOptionalNum(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}
const parseNum = (val: unknown): number => parseOptionalNum(val) ?? 0;

function extractScaledMicros(
  scale: number,
  fields: { sodium?: unknown; sugar?: unknown; satFat?: unknown; chol?: unknown }
): Micronutrients {
  const micros: Micronutrients = {};
  const add = (key: keyof Micronutrients, raw: unknown) => {
    const v = parseOptionalNum(raw);
    if (v !== undefined) micros[key] = round2(v * scale);
  };
  add('sodiumMg', fields.sodium);
  add('sugarG', fields.sugar);
  add('saturatedFatG', fields.satFat);
  add('cholesterolMg', fields.chol);
  return micros;
}

export class OffSearchHttpError extends Error {
  readonly host: string;
  readonly status: number;
  constructor(host: string, status: number) {
    super(`OFF (${host}) returned ${status}`);
    this.name = 'OffSearchHttpError';
    this.host = host;
    this.status = status;
  }
}

function isValidSearchFoodItem(item: FoodItem | null): item is FoodItem {
  if (!item || item.name === 'Unknown Food') return false;
  const { calories, protein, carbs, fat } = item.nutrientsPerBasis;
  return !(calories === 0 && protein === 0 && carbs === 0 && fat === 0);
}

function mapOffProductsToFoodItems(rawProducts: unknown[], regionTag?: string): FoodItem[] {
  const items: FoodItem[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawProducts) {
    if (!raw || typeof raw !== 'object') continue;
    const prod = raw as OffProduct & { code?: string };
    const code = typeof prod.code === 'string' ? prod.code.trim() : '';
    if (!code) continue;
    const parsed = parseOffProduct(code, { status: 1, product: prod });
    if (!isValidSearchFoodItem(parsed)) continue;
    if (regionTag && !parsed.region) parsed.region = regionTag;
    parsed.accuracyTier = 4;
    if (!seenIds.has(parsed.id)) {
      seenIds.add(parsed.id);
      items.push(enrichItem(parsed));
    }
  }
  return items;
}

export async function searchOffIndexProducts(
  query: string,
  signal?: AbortSignal,
  _region?: string,
  limit = MAX_OFF_INDEX_PRODUCT_FETCHES
): Promise<Array<OffProduct & { code: string }>> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const maxCodes = Number.isFinite(limit)
    ? Math.max(1, Math.min(MAX_OFF_INDEX_PRODUCT_FETCHES, Math.round(limit)))
    : MAX_OFF_INDEX_PRODUCT_FETCHES;

  const url = new URL('https://search.openfoodfacts.org/search');
  url.searchParams.set('q', trimmed.replace(LUCENE_SPECIAL_CHARS_RE, '\\$&'));
  url.searchParams.set('page_size', '12');
  url.searchParams.set('fields', 'code,obsolete');

  const res = await fetchWithTimeout(url.toString(), { method: 'GET', headers: OFF_HEADERS }, signal);
  if (!res.ok) throw new OffSearchHttpError('search.openfoodfacts.org', res.status);

  const data = (await res.json()) as { hits?: Array<{ code?: unknown; obsolete?: unknown }>; products?: Array<{ code?: unknown; obsolete?: unknown }> };
  const rawHits = Array.isArray(data?.hits) ? data.hits : Array.isArray(data?.products) ? data.products : [];
  const codes: string[] = [];
  const seenCodes = new Set<string>();
  for (const hit of rawHits) {
    if (!hit || typeof hit !== 'object') continue;
    if (hit.obsolete === true || hit.obsolete === 1 || (typeof hit.obsolete === 'string' && hit.obsolete.toLowerCase() === 'true')) continue;
    const code = typeof hit.code === 'string' ? hit.code.trim() : typeof hit.code === 'number' ? String(hit.code) : '';
    if (!VALID_OFF_BARCODE_RE.test(code) || seenCodes.has(code)) continue;
    seenCodes.add(code);
    codes.push(code);
    if (codes.length >= maxCodes) break;
  }
  if (codes.length === 0) return [];

  const settled = await Promise.allSettled(codes.map((code) => fetchOffProduct(code, signal)));
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  }
  const products: Array<OffProduct & { code: string }> = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value && isValidSearchFoodItem(parseOffProduct(r.value.code, { status: 1, product: r.value }))) {
      products.push(r.value);
    }
  }
  return products;
}

async function fetchOffHostSearch(host: string, query: string, regionTag: string | undefined, signal?: AbortSignal): Promise<FoodItem[]> {
  const url = new URL(`https://${host}/cgi/search.pl`);
  url.searchParams.set('search_terms', query);
  url.searchParams.set('search_simple', '1');
  url.searchParams.set('action', 'process');
  url.searchParams.set('json', '1');
  url.searchParams.set('page_size', '15');
  url.searchParams.set('fields', OFF_FIELDS);
  const res = await fetchWithTimeout(url.toString(), { method: 'GET', headers: OFF_HEADERS }, signal);
  if (!res.ok) throw new OffSearchHttpError(host, res.status);
  const data = (await res.json()) as { products?: unknown[] };
  return mapOffProductsToFoodItems(Array.isArray(data?.products) ? data.products : [], regionTag);
}

async function searchOffLive(query: string, region?: string, signal?: AbortSignal): Promise<FoodItem[]> {
  const cleanRegion = (region ?? '').trim().toLowerCase();
  const regionTag = /^[a-z]{2}$/.test(cleanRegion) && cleanRegion !== 'us' ? cleanRegion.toUpperCase() : undefined;
  try {
    if (!regionTag) return await fetchOffHostSearch('world.openfoodfacts.org', query, undefined, signal);
    const settled = await Promise.allSettled([
      fetchOffHostSearch(`${cleanRegion}.openfoodfacts.org`, query, regionTag, signal),
      fetchOffHostSearch('world.openfoodfacts.org', query, undefined, signal),
    ]);
    const combined: FoodItem[] = [];
    let succeeded = 0;
    let lastError: unknown;
    for (const r of settled) {
      if (r.status === 'fulfilled') { succeeded++; combined.push(...r.value); }
      else lastError = r.reason;
    }
    if (succeeded === 0 && lastError) throw lastError;
    return combined;
  } catch (error) {
    if (!signal?.aborted && error instanceof OffSearchHttpError && error.status >= 500) {
      return mapOffProductsToFoodItems(await searchOffIndexProducts(query, signal, region), regionTag);
    }
    throw error;
  }
}

async function searchUsdaLive(query: string, signal?: AbortSignal): Promise<FoodItem[]> {
  const url = new URL('https://api.nal.usda.gov/fdc/v1/foods/search');
  url.searchParams.set('query', query);
  url.searchParams.set('pageSize', '15');
  url.searchParams.set('dataType', 'Foundation,SR Legacy,Survey (FNDDS),Branded');
  url.searchParams.set('api_key', process.env.USDA_API_KEY?.trim() || 'DEMO_KEY');
  const res = await fetchWithTimeout(url.toString(), { method: 'GET', headers: { Accept: 'application/json' } }, signal);
  if (!res.ok) throw new Error(`USDA returned ${res.status}`);
  const data = (await res.json()) as { foods?: UsdaFoodPayload[] };
  return (Array.isArray(data?.foods) ? data.foods : []).map((raw) => {
    const item = mapUsdaFoodToFoodItem(raw, 'usda');
    item.accuracyTier = raw.dataType === 'Branded' ? 2 : 1;
    return enrichItem(item);
  });
}

// ============================================================================
// 3. Opt-In FatSecret Platform API (OAuth2 client_credentials)
// ============================================================================

async function getFatSecretAccessToken(signal?: AbortSignal): Promise<string> {
  const credKey = `${process.env.FATSECRET_CLIENT_ID?.trim() ?? ''}:${process.env.FATSECRET_CLIENT_SECRET?.trim() ?? ''}`;
  if (fatSecretTokenCache && fatSecretTokenCache.credKey === credKey && Date.now() < fatSecretTokenCache.expiresAt) {
    return fatSecretTokenCache.token;
  }
  const res = await fetchWithTimeout(
    'https://oauth.fatsecret.com/connect/token',
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(credKey, 'utf8').toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials&scope=basic',
    },
    signal
  );
  if (!res.ok) throw new Error(`FatSecret OAuth returned ${res.status}`);
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data?.access_token) throw new Error('FatSecret OAuth response missing access_token');
  const expiresInSec = typeof data.expires_in === 'number' && data.expires_in > 120 ? data.expires_in - 60 : 3000;
  fatSecretTokenCache = { token: data.access_token, credKey, expiresAt: Date.now() + expiresInSec * 1000 };
  return data.access_token;
}

interface FatSecretServingRaw {
  serving_description?: string; metric_serving_amount?: string | number; metric_serving_unit?: string;
  calories?: string | number; protein?: string | number; carbohydrate?: string | number;
  fat?: string | number; fiber?: string | number; sodium?: string | number;
  sugar?: string | number; saturated_fat?: string | number; cholesterol?: string | number;
}
interface FatSecretFoodRaw {
  food_id?: string | number; food_name?: string; brand_name?: string; food_description?: string;
  servings?: { serving?: FatSecretServingRaw | FatSecretServingRaw[] };
}

function mapFatSecretFood(raw: FatSecretFoodRaw, barcode?: string): FoodItem | null {
  const foodId = raw.food_id != null ? String(raw.food_id).trim() : '';
  const name = typeof raw.food_name === 'string' ? raw.food_name.trim() : '';
  if (!foodId || !name) return null;
  const brand = typeof raw.brand_name === 'string' && raw.brand_name.trim() ? raw.brand_name.trim() : undefined;
  const rawServings = raw.servings?.serving;
  const servingsList = Array.isArray(rawServings) ? rawServings : rawServings ? [rawServings] : [];

  if (servingsList.length > 0) {
    const primary =
      servingsList.find((s) => (s.metric_serving_unit === 'g' || s.metric_serving_unit === 'ml') && parseNum(s.metric_serving_amount) === 100) ??
      servingsList[0];
    const metricAmount = parseNum(primary.metric_serving_amount);
    const metricUnit = (primary.metric_serving_unit ?? '').toLowerCase();
    const isMetric100 = (metricUnit === 'g' || metricUnit === 'ml') && metricAmount > 0;
    const scale = isMetric100 ? 100 / metricAmount : 1;
    const basis: NutritionBasis = isMetric100 ? (metricUnit === 'ml' ? 'per100ml' : 'per100g') : 'perServing';
    const servingOptions: FoodServingOption[] = [];
    for (const s of servingsList) {
      const amt = parseNum(s.metric_serving_amount);
      const parsed = amt > 0 && s.serving_description ? parseHouseholdServingText(s.serving_description) : null;
      if (parsed && parsed.unit !== 'g' && parsed.unit !== 'ml') {
        const grams = round2(amt / parsed.count);
        if (grams > 0) servingOptions.push({ id: parsed.unit, label: `${parsed.unit} (${grams}${metricUnit === 'ml' ? 'ml' : 'g'})`, unit: parsed.unit, grams, defaultAmount: 1 });
      }
    }
    return enrichItem({
      id: `fatsecret:${foodId}`, ...(barcode ? { barcode } : {}), source: 'fatsecret', accuracyTier: 3, name, brand, basis,
      servingSize: basis === 'perServing' ? 1 : 100,
      servingUnit: basis === 'per100ml' ? 'ml' : basis === 'per100g' ? 'g' : 'serving',
      ...(metricAmount > 0 ? { servingWeightGrams: round2(metricAmount) } : {}),
      ...(servingOptions.length > 0 ? { servingOptions } : {}),
      nutrientsPerBasis: {
        calories: round2(Math.max(0, parseNum(primary.calories) * scale)),
        protein: round2(Math.max(0, parseNum(primary.protein) * scale)),
        carbs: round2(Math.max(0, parseNum(primary.carbohydrate) * scale)),
        fat: round2(Math.max(0, parseNum(primary.fat) * scale)),
        fiber: round2(Math.max(0, parseNum(primary.fiber) * scale)),
      },
      micronutrientsPerBasis: extractScaledMicros(scale, { sodium: primary.sodium, sugar: primary.sugar, satFat: primary.saturated_fat, chol: primary.cholesterol }),
      updatedAt: Date.now(),
    });
  }

  const desc = typeof raw.food_description === 'string' ? raw.food_description : '';
  const calories = parseNum(desc.match(/Calories:\s*([\d.]+)\s*kcal/i)?.[1]);
  const fat = parseNum(desc.match(/Fat:\s*([\d.]+)\s*g/i)?.[1]);
  const carbs = parseNum(desc.match(/Carbs:\s*([\d.]+)\s*g/i)?.[1]);
  const protein = parseNum(desc.match(/Protein:\s*([\d.]+)\s*g/i)?.[1]);
  const perText = desc.match(/^Per\s+([^-]+?)\s*-/i)?.[1]?.trim();
  const metricMatch = perText?.match(/^([\d.]+)\s*(g|ml)$/i);
  const metricAmt = metricMatch ? parseNum(metricMatch[1]) : 0;
  const isMetric = metricAmt > 0;
  const scale = isMetric ? 100 / metricAmt : 1;
  const unit = metricMatch?.[2].toLowerCase() ?? '';
  const basis: NutritionBasis = isMetric ? (unit === 'ml' ? 'per100ml' : 'per100g') : 'perServing';

  return enrichItem({
    id: `fatsecret:${foodId}`, ...(barcode ? { barcode } : {}), source: 'fatsecret', accuracyTier: 3, name, brand, basis,
    servingSize: isMetric ? 100 : 1,
    servingUnit: isMetric ? unit : (perText || 'serving'),
    ...(isMetric && metricAmt !== 100 ? { servingWeightGrams: round2(metricAmt) } : {}),
    nutrientsPerBasis: {
      calories: round2(calories * scale), protein: round2(protein * scale),
      carbs: round2(carbs * scale), fat: round2(fat * scale), fiber: 0,
    },
    micronutrientsPerBasis: {}, updatedAt: Date.now(),
  });
}

const FATSECRET_METHOD_URL = 'https://platform.fatsecret.com/rest/server.api';
const encodeOAuthParam = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

function signFatSecretSearch(params: URLSearchParams, key: string, secret: string): void {
  params.set('oauth_consumer_key', key);
  params.set('oauth_signature_method', 'HMAC-SHA1');
  params.set('oauth_timestamp', String(Math.floor(Date.now() / 1000)));
  params.set('oauth_nonce', randomBytes(16).toString('hex'));
  params.set('oauth_version', '1.0');

  const encoded = Array.from(params, ([name, value]) => [encodeOAuthParam(name), encodeOAuthParam(value)]);
  encoded.sort(([ak, av], [bk, bv]) => ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0);
  const normalized = encoded.map(([name, value]) => `${name}=${value}`).join('&');
  const base = ['POST', FATSECRET_METHOD_URL, normalized].map(encodeOAuthParam).join('&');
  const signature = createHmac('sha1', `${encodeOAuthParam(secret)}&`).update(base).digest('base64');
  params.set('oauth_signature', signature);
}

async function searchFatSecretLive(query: string, signal?: AbortSignal): Promise<FoodItem[]> {
  const params = new URLSearchParams({
    method: 'foods.search',
    search_expression: query,
    format: 'json',
    max_results: '15',
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  const oauth1 = getFatSecretOAuth1Credentials();
  if (oauth1) {
    signFatSecretSearch(params, oauth1.key, oauth1.secret);
  } else {
    headers.Authorization = `Bearer ${await getFatSecretAccessToken(signal)}`;
  }
  const res = await fetchWithTimeout(
    FATSECRET_METHOD_URL,
    { method: 'POST', headers, body: params.toString() },
    signal
  );
  if (!res.ok) throw new Error(`FatSecret search returned ${res.status}`);
  const payload = (await res.json()) as {
    error?: { code?: unknown };
    foods?: { food?: FatSecretFoodRaw | FatSecretFoodRaw[] };
  };
  if (payload?.error) {
    // The method-based API can report an error in a successful HTTP response.
    // Only surface the numeric code: the provider message can contain details.
    const code = payload.error.code;
    const safeCode = (typeof code === 'number' || typeof code === 'string') && /^\d{1,5}$/.test(String(code))
      ? String(code)
      : null;
    throw new Error(safeCode ? `FatSecret API error ${safeCode}` : 'FatSecret API error');
  }
  const rawFood = payload?.foods?.food;
  return (Array.isArray(rawFood) ? rawFood : rawFood ? [rawFood] : [])
    .map((e) => mapFatSecretFood(e))
    .filter((x): x is FoodItem => x !== null);
}

interface EdamamHint {
  food?: {
    foodId?: string; label?: string; brand?: string; category?: string;
    nutrients?: { ENERC_KCAL?: number; PROCNT?: number; FAT?: number; CHOCDF?: number; FIBTG?: number };
  };
  measures?: Array<{ label?: string; weight?: number }>;
}

async function searchEdamamLive(query: string, signal?: AbortSignal): Promise<FoodItem[]> {
  const url = new URL('https://api.edamam.com/api/food-database/v2/parser');
  url.searchParams.set('app_id', process.env.EDAMAM_APP_ID?.trim() ?? '');
  url.searchParams.set('app_key', process.env.EDAMAM_APP_KEY?.trim() ?? '');
  url.searchParams.set('ingr', query);
  const res = await fetchWithTimeout(url.toString(), { method: 'GET', headers: { Accept: 'application/json' } }, signal);
  if (!res.ok) throw new Error(`Edamam returned ${res.status}`);
  const data = (await res.json()) as { hints?: EdamamHint[] };
  const items: FoodItem[] = [];
  const seenIds = new Set<string>();
  for (const hint of (Array.isArray(data?.hints) ? data.hints : []).slice(0, 15)) {
    const food = hint?.food;
    const foodId = typeof food?.foodId === 'string' ? food.foodId.trim() : '';
    const name = typeof food?.label === 'string' ? food.label.trim() : '';
    const id = `edamam:${foodId}`;
    if (!foodId || !name || seenIds.has(id)) continue;
    seenIds.add(id);
    const n = food?.nutrients ?? {};
    const servingOptions: FoodServingOption[] = [];
    for (const m of Array.isArray(hint.measures) ? hint.measures : []) {
      const w = parseNum(m?.weight);
      const parsed = w > 0 && m?.label ? parseHouseholdServingText(`1 ${m.label}`) : null;
      if (parsed && parsed.unit !== 'g' && parsed.unit !== 'ml') {
        const grams = round2(w / parsed.count);
        if (grams > 0) servingOptions.push({ id: parsed.unit, label: `${parsed.unit} (${grams}g)`, unit: parsed.unit, grams, defaultAmount: 1 });
      }
    }
    items.push(enrichItem({
      id, source: 'edamam', accuracyTier: 3, name,
      brand: typeof food?.brand === 'string' && food.brand.trim() ? food.brand.trim() : undefined,
      category: typeof food?.category === 'string' && food.category.trim() ? food.category.trim() : undefined,
      basis: 'per100g', servingSize: 100, servingUnit: 'g',
      ...(servingOptions.length > 0 ? { servingOptions, servingWeightGrams: servingOptions[0].grams } : {}),
      nutrientsPerBasis: {
        calories: round2(Math.max(0, parseNum(n.ENERC_KCAL))), protein: round2(Math.max(0, parseNum(n.PROCNT))),
        carbs: round2(Math.max(0, parseNum(n.CHOCDF))), fat: round2(Math.max(0, parseNum(n.FAT))),
        fiber: round2(Math.max(0, parseNum(n.FIBTG))),
      },
      micronutrientsPerBasis: {}, updatedAt: Date.now(),
    }));
  }
  return items;
}

interface NutritionixFoodRaw {
  nix_item_id?: string; food_name?: string; brand_name?: string; serving_qty?: number;
  serving_unit?: string; serving_weight_grams?: number | null; nf_calories?: number;
  nf_protein?: number; nf_total_carbohydrate?: number; nf_total_fat?: number;
  nf_dietary_fiber?: number; nf_sodium?: number; nf_sugars?: number;
  nf_saturated_fat?: number; nf_cholesterol?: number; upc?: string;
}

function mapNutritionixFood(raw: NutritionixFoodRaw, barcodeOverride?: string): FoodItem | null {
  const name = typeof raw.food_name === 'string' ? raw.food_name.trim() : '';
  if (!name) return null;
  const rawId =
    (typeof raw.nix_item_id === 'string' && raw.nix_item_id.trim()) ||
    name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!rawId) return null;

  const weightGrams = parseOptionalNum(raw.serving_weight_grams);
  const hasWeight = weightGrams !== undefined && weightGrams > 0;
  const scale = hasWeight ? 100 / weightGrams : 1;
  const servingOptions: FoodServingOption[] = [];
  if (hasWeight) {
    const qty = parseNum(raw.serving_qty) || 1;
    const rawUnit = typeof raw.serving_unit === 'string' ? raw.serving_unit.trim() : '';
    const parsed = rawUnit ? parseHouseholdServingText(`${qty} ${rawUnit}`) : null;
    const unit = parsed?.unit && parsed.unit !== 'g' && parsed.unit !== 'ml' ? parsed.unit : 'serving';
    const perUnitGrams = round2(weightGrams / (parsed?.count ?? qty));
    if (perUnitGrams > 0) servingOptions.push({ id: unit, label: `${unit} (${perUnitGrams}g)`, unit, grams: perUnitGrams, defaultAmount: 1 });
  }
  const barcode = normalizeBarcode(barcodeOverride ?? raw.upc);
  return enrichItem({
    id: `nutritionix:${rawId}`, ...(barcode ? { barcode } : {}), source: 'nutritionix', accuracyTier: 3, name,
    brand: typeof raw.brand_name === 'string' && raw.brand_name.trim() ? raw.brand_name.trim() : undefined,
    basis: hasWeight ? 'per100g' : 'perServing',
    servingSize: hasWeight ? 100 : parseNum(raw.serving_qty) || 1,
    servingUnit: hasWeight ? 'g' : (raw.serving_unit?.trim() || 'serving'),
    ...(hasWeight ? { servingWeightGrams: round2(weightGrams) } : {}),
    ...(servingOptions.length > 0 ? { servingOptions } : {}),
    nutrientsPerBasis: {
      calories: round2(Math.max(0, parseNum(raw.nf_calories) * scale)),
      protein: round2(Math.max(0, parseNum(raw.nf_protein) * scale)),
      carbs: round2(Math.max(0, parseNum(raw.nf_total_carbohydrate) * scale)),
      fat: round2(Math.max(0, parseNum(raw.nf_total_fat) * scale)),
      fiber: round2(Math.max(0, parseNum(raw.nf_dietary_fiber) * scale)),
    },
    micronutrientsPerBasis: extractScaledMicros(scale, { sodium: raw.nf_sodium, sugar: raw.nf_sugars, satFat: raw.nf_saturated_fat, chol: raw.nf_cholesterol }),
    updatedAt: Date.now(),
  });
}

const nutritionixHeaders = () => ({
  'x-app-id': process.env.NUTRITIONIX_APP_ID?.trim() ?? '',
  'x-app-key': process.env.NUTRITIONIX_APP_KEY?.trim() ?? '',
  Accept: 'application/json',
});

async function searchNutritionixLive(query: string, signal?: AbortSignal): Promise<FoodItem[]> {
  const url = new URL('https://trackapi.nutritionix.com/v2/search/instant');
  url.searchParams.set('query', query);
  url.searchParams.set('detailed', 'true');
  const res = await fetchWithTimeout(url.toString(), { method: 'GET', headers: nutritionixHeaders() }, signal);
  if (!res.ok) throw new Error(`Nutritionix returned ${res.status}`);
  const data = (await res.json()) as { common?: NutritionixFoodRaw[]; branded?: NutritionixFoodRaw[] };
  return [
    ...(Array.isArray(data?.common) ? data.common.slice(0, 8) : []),
    ...(Array.isArray(data?.branded) ? data.branded.slice(0, 12) : []),
  ]
    .map((e) => mapNutritionixFood(e))
    .filter((x): x is FoodItem => x !== null);
}

export async function searchLiveProviders(
  query: string,
  options?: { region?: string; signal?: AbortSignal }
): Promise<LiveSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) return { items: [], providersUsed: [] };
  const configured = getConfiguredLiveProviders();
  const fatsecretAuth = configured.includes('fatsecret') ? (getFatSecretOAuth1Credentials() ? 'oauth1' : 'oauth2') : undefined;
  const cacheKey = `${trimmed.toLowerCase()}|${(options?.region ?? '').trim().toLowerCase()}|${configured.join(',')}|${fatsecretAuth ?? ''}`;
  const cached = getBoundedCache(searchCache, cacheKey);
  if (cached) return cached;

  const runners: Record<string, () => Promise<FoodItem[]>> = {
    off: () => searchOffLive(trimmed, options?.region, options?.signal),
    usda: () => searchUsdaLive(trimmed, options?.signal),
    fatsecret: () => searchFatSecretLive(trimmed, options?.signal),
    edamam: () => searchEdamamLive(trimmed, options?.signal),
    nutritionix: () => searchNutritionixLive(trimmed, options?.signal),
  };

  const settled = await Promise.allSettled(
    configured.map(async (provider) => ({ provider, items: await (runners[provider]?.() ?? Promise.resolve([])) }))
  );
  const allItems: FoodItem[] = [];
  const providersUsed: string[] = [];
  const errors: string[] = [];
  settled.forEach((outcome, idx) => {
    if (outcome.status === 'fulfilled') {
      providersUsed.push(outcome.value.provider);
      allItems.push(...outcome.value.items);
    } else {
      const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      errors.push(`${configured[idx]}: ${msg}`);
    }
  });

  const result: LiveSearchResult = {
    items: deduplicateSearchResults(allItems),
    providersUsed,
    ...(fatsecretAuth ? { fatsecretAuth } : {}),
    ...(providersUsed.includes('fatsecret')
      ? { fatsecretResultCount: allItems.filter((item) => item.source === 'fatsecret').length }
      : {}),
    ...(errors.length > 0 ? { partialError: errors.join('; ') } : {}),
  };
  if (providersUsed.length > 0 && errors.length === 0) setBoundedCache(searchCache, cacheKey, result);
  return result;
}

/**
 * Fetches a single Open Food Facts v2 product record by barcode.
 */
export async function fetchOffProduct(
  code: string,
  signal?: AbortSignal
): Promise<(OffProduct & { code: string }) | null> {
  const res = await fetchWithTimeout(
    `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=${OFF_FIELDS}`,
    { method: 'GET', headers: OFF_HEADERS },
    signal
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { status?: number; code?: string; product?: OffProduct };
  if (!data || data.status === 0 || !data.product || typeof data.product !== 'object') return null;
  const resolvedCode =
    (typeof data.product.code === 'string' && data.product.code.trim()) ||
    (typeof data.code === 'string' && data.code.trim()) ||
    code;
  return { ...data.product, code: resolvedCode };
}

async function lookupOffBarcode(code: string, signal?: AbortSignal): Promise<FoodItem | null> {
  const product = await fetchOffProduct(code, signal);
  const item = product ? parseOffProduct(code, { status: 1, product }) : null;
  if (!item) return null;
  item.accuracyTier = 4;
  item.barcode = normalizeBarcode(code) ?? code;
  return enrichItem(item);
}

async function lookupNutritionixBarcode(code: string, signal?: AbortSignal): Promise<FoodItem | null> {
  const res = await fetchWithTimeout(
    `https://trackapi.nutritionix.com/v2/search/item?upc=${encodeURIComponent(code)}`,
    { method: 'GET', headers: nutritionixHeaders() },
    signal
  );
  if (!res.ok) return null;
  const first = ((await res.json()) as { foods?: NutritionixFoodRaw[] })?.foods?.[0];
  return first ? mapNutritionixFood(first, code) : null;
}

async function lookupFatSecretBarcode(code: string, signal?: AbortSignal): Promise<FoodItem | null> {
  const token = await getFatSecretAccessToken(signal);
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const findRes = await fetchWithTimeout(
    `https://platform.fatsecret.com/rest/food/barcode/find-by-id/v1?barcode=${encodeURIComponent(code.padStart(13, '0'))}&format=json`,
    { method: 'GET', headers },
    signal
  );
  if (!findRes.ok) return null;
  const foodId = ((await findRes.json()) as { food_id?: { value?: string } })?.food_id?.value?.trim();
  if (!foodId) return null;
  const detailRes = await fetchWithTimeout(
    `https://platform.fatsecret.com/rest/food/v4?food_id=${encodeURIComponent(foodId)}&format=json`,
    { method: 'GET', headers },
    signal
  );
  if (!detailRes.ok) return null;
  const food = ((await detailRes.json()) as { food?: FatSecretFoodRaw })?.food;
  return food ? mapFatSecretFood(food, normalizeBarcode(code) ?? code) : null;
}

export async function lookupBarcodeLiveProviders(
  barcode: string,
  options?: { signal?: AbortSignal }
): Promise<FoodItem | null> {
  if (!barcode || typeof barcode !== 'string') return null;
  const normalized = normalizeBarcode(barcode);
  const rawDigits = barcode.replace(/\D+/g, '');
  if (!normalized && (rawDigits.length < 8 || rawDigits.length > 14)) return null;

  const lookupCode = rawDigits.length >= 8 && rawDigits.length <= 14 ? rawDigits : normalized!;
  const configured = getConfiguredLiveProviders().filter((provider) => provider !== 'fatsecret' || hasFatSecretOAuth2());
  const cacheKey = `${normalized ?? lookupCode}|${configured.join(',')}`;
  const cached = getBoundedCache(barcodeCache, cacheKey);
  if (cached !== undefined) return cached;

  const lookups: Array<() => Promise<FoodItem | null>> = [
    () => lookupOffBarcode(lookupCode, options?.signal),
    ...(configured.includes('nutritionix') ? [() => lookupNutritionixBarcode(lookupCode, options?.signal)] : []),
    ...(configured.includes('fatsecret') ? [() => lookupFatSecretBarcode(lookupCode, options?.signal)] : []),
  ];
  for (const run of lookups) {
    try {
      const hit = await run();
      if (hit) { setBoundedCache(barcodeCache, cacheKey, hit); return hit; }
    } catch { /* fall through to next provider */ }
  }
  return null;
}
