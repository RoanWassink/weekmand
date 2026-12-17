import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Catalog, normalize, slug } from './catalog.ts';
import type { Feedback, ProductLink, Store } from './db.ts';
import { check, Problem } from './errors.ts';
import { detectHabits, ruleId } from './learn.ts';
import type { PicnicHistory } from './picnic-history.ts';
import { allowedOn, allowedRecipes, buildPlan, mealNeeds, parseWish, portions, proposeMenu, recipeCost, stockState } from './planner.ts';
import type { Extra, OrderOptions, Plan, PlanMeal, ProductOption, Regular } from './planner.ts';
import type { Secrets } from './secrets.ts';
import { applyChange, MockShop, PicnicShop, quantityOf, SelfShop } from './shop.ts';
import type { PlacedOrder, Shop } from './shop.ts';
import { addDays, clock, dayName, isoWeek, localDate, weekday, weekdays } from './time.ts';
import type { AvoidRule, BaseUnit, Category, DeliverySlot, Household, IngredientDef, Meal, PantryItem, Recipe, ShopCart, ShopProduct } from './types.ts';
import { convert, euro, formatAmount, packAmount, parseUnitQuantity, toBase } from './units.ts';
import { adjustmentLine, bonusPerLine, budgetCategories, budgetFor, categoryFromCatalog, categoryKeys, kindKeys, kindOf, labelKey, matchDiscounts, periodRange, priceChanges, ruleCategory, shopName, summarize, toCsv } from './budget.ts';
import type { BudgetCategory, Period, ProductLabel, ReceiptPhoto, Spend, SpendDiscount, SpendKind, SpendLine, SpendSource } from './budget.ts';
import type { ImageInput } from './ai.ts';
import { importPicnicRecipes } from './picnic-recipes.ts';
import { AH_LOGIN_URL, AlbertHeijn } from './ah.ts';
import type { AhDiscount, AhReceiptLine } from './ah.ts';
import { Lidl } from './lidl.ts';
import type { LidlLine } from './lidl.ts';
import { discoverWebRecipes, extractRecipe, fetchPage, findWebRecipe, findWebRecipes, previewRecipe, recipeFromText, siteOf } from './recipe-import.ts';
import type { Preview, WebRecipeHit } from './recipe-import.ts';

export const defaultHousehold: Household = { adults: 2, children: 0, toddlers: 0, budget: 80, vegetarian: false, exclude: [], days: 5, favoriteShare: 40 };
type Ledger = { cartId: string; lines: Record<string, number> };
type StoredReview = { id: string; createdAt: number; plan: Plan; done?: boolean };
export type Notice = { text: string; buttons?: { label: string; data: string }[]; key?: string };

const day = 86_400_000;
export type ShopMode = 'mock' | 'picnic' | 'self';

/** Regels op een kassabon die geen boodschappen zijn. */
const notGroceries = /statiegeld|emballage|zegel|airmiles|air miles|bonus|korting|draagtas|\btas\b|cadeaukaart|toeslag|retour/i;
/** 'AH HALFVOLLE MELK 1L' → 'halfvolle melk': merk en maat eraf, zodat de catalogus het herkent. */
export function receiptName(name: string) {
  return name.toLowerCase().replace(/^(ah basic|ah excellent|ah biologisch|ah bio|ah terra|g'woon|ah)\s+/, '')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+\s*)?(g|gr|gram|kg|ml|cl|l|ltr|liter|st|stuks?)\b/g, ' ')
    .replace(/\d+/g, ' ').replace(/\b[a-z]\b/g, ' ').replace(/\s+/g, ' ').trim();
}
export type AhReceiptLog = { id: string; date: string; total: number | null; counted: string[]; unmatched: string[]; ignored?: string[] };
/** Wat Weekmand over een bonregel heeft geleerd: een ingrediënt (met inhoud per stuk) of null = geen boodschap. */
export type ReceiptAlias = { key: string | null; amount?: number; by: 'ai' | 'user' };
export type ReceiptMatch = { receipt: string; kind: 'existing' | 'new' | 'ignore' | 'unknown'; key?: string; name?: string; unit?: string; category?: string; amount?: number };
/** null: er is geen AI gekoppeld. */
/** Een nieuw product aanmaken als Weekmand de naam niet kent. */
export type NewIngredient = { unit?: unknown; category?: unknown };
export type ReceiptMatcher = (lines: string[], ingredients: { key: string; name: string; unit: BaseUnit }[]) => Promise<ReceiptMatch[] | null>;
export const receiptKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');
/** null: er is geen AI gekoppeld. */
/** Een recept zoals de AI het teruggeeft, klaar voor catalog.addRecipe. */
export type AdaptedRecipe = { name: string; minutes?: number; steps?: string; tags?: string[]; ingredients: { name: string; amount: number; unit: string; category?: string }[] };
/** Past een recept aan volgens een opmerking; null: geen AI gekoppeld. */
export type RecipeAdapter = (recipe: { name: string; minutes: number; steps: string; tags: string[]; ingredients: { name: string; amount: number; unit: string }[] }, note: string) => Promise<AdaptedRecipe | null>;
/** Wat de AI krijgt om het menu samen te stellen. */
export type MenuRequest = {
  today: string; dates: { date: string; day: string }[]; household: string; wish: string;
  recent: string[]; favorites: string[]; disliked: string[]; known: { id: string; name: string; tags: string[] }[];
  /** Kort geleden weggeklikt (Vervangen): niet opnieuw voorstellen. */
  rejected?: string[];
};
/** Per dag een bekend recept, of een nieuw gerecht met een zoekterm voor een receptensite. */
export type MenuIdea = { date: string; recipeId: string } | { date: string; name: string; query: string; tags: string[] };
/** Stelt het menu samen met een AI; null: geen AI gekoppeld. */
export type MenuPlanner = (input: MenuRequest) => Promise<MenuIdea[] | null>;
export type ProductClassifier = (names: string[]) => Promise<{ name: string; category: BudgetCategory; kind: SpendKind }[] | null>;
/** Een lastige productkeuze: welk Picnic-product past bij dit ingrediënt, in deze gerechten? */
export type ProductChoice = { key: string; ingredient: string; unit: string; recipes: string[]; rejected?: string; candidates: { id: string; name: string; unitQuantity: string; cents: number }[] };
/** productId null: geen enkel product past (dan kiest het huishouden zelf). null als geheel: geen AI. */
export type ProductChooser = (asks: ProductChoice[]) => Promise<{ key: string; productId: string | null; reason: string }[] | null>;
/** Een automatisch gekozen product om na te kijken. */
export type LinkReview = { key: string; ingredient: string; product: string; recipes: string[] };
export type LinkReviewer = (links: LinkReview[]) => Promise<{ key: string; fits: boolean; reason: string }[] | null>;
/** Oordeel van de AI over het product dat nu aan een ingrediënt hangt (per product-id). */
type LinkCheck = { productId: string; fits: boolean; reason?: string; at: number };
/** Een keuze die tijdens het koppelen naar de AI gaat. redo: het afgekeurde product dat nu gekoppeld is. */
type Ask = { def: IngredientDef; results: ShopProduct[]; fits: ShopProduct[]; candidates: ShopProduct[]; fallback: ShopProduct; redo?: ProductLink };
type BudgetPrefs = { monthCents?: number; limits?: Partial<Record<BudgetCategory, number>> };
/** De laatste mandberekening met de Picnic-mand waarmee hij gemaakt is, voor na een herstart. */
type PlanSnapshot = { at: number; shopMode: ShopMode; plan: Awaited<ReturnType<Weekmand['plan']>>; cart: ShopCart; cartAt: number };
const categories: Category[] = ['groente-fruit', 'aardappel', 'vlees', 'vis', 'vega', 'zuivel-eieren', 'kaas', 'brood', 'pasta-rijst', 'conserven', 'kruiden-sauzen', 'olie-azijn', 'bakken', 'diepvries', 'drinken', 'ontbijt', 'snacks', 'huishouden'];


/** Productnaam zonder maat: 'Kippendijfilet 800 g' en 'Kippendijfilet 400 g' zijn hetzelfde product. */
/** Past dit product bij het ingrediënt? Niet als de naam een "niet dit"-woord bevat (puntpaprika is geen paprika om te vullen). */
export function acceptable(def: IngredientDef, productName: string) {
  const words = normalize(productName);
  return !(def.avoid ?? []).some(w => words.includes(normalize(w)));
}

/** Heet het product precies zoals het ingrediënt (naam of synoniem)? Dan valt er niets af te wegen. */
function exactProduct(def: IngredientDef, productName: string) {
  return [normalize(def.name), def.key.replace(/-/g, ' '), ...(def.aliases ?? []).map(normalize)].includes(baseName(productName));
}

export function baseName(name: string) {
  const sizeWords = /\b(x|g|gr|gram|kg|kilo|ml|cl|l|liter|st|stuk|stuks|ca|xl|pack|voordeelverpakking|voordeelpak|grootverpakking|familieverpakking)\b/g;
  return normalize(name.replace(/\d+(?:[.,]\d+)?/g, ' ')).replace(sizeWords, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Hoe lang een lezing van de Picnic-mand en de bezorgmomenten goed blijft: hooguit twee keer per
 * dag vanzelf. "Ververs uit Picnic" en doorvoeren lezen altijd vers.
 */
export const PICNIC_READ_INTERVAL = 12 * 36e5;

/** Kort overzicht van een afgerekende bestelling, voor het voorstel, de chat en de webapp. */
const placedView = (o: PlacedOrder) => ({
  id: o.id, date: localDate(Date.parse(o.windowStart)), windowStart: o.windowStart, totalCents: o.totalCents,
  count: o.lines.reduce((n, l) => n + l.quantity, 0),
});
/**
 * Productkennis die met Weekmand meekomt (scripts/export-products.mjs): AH-verpakkingen per
 * kassa-id en de indeling van productnamen. Scheelt andere installaties verzoeken aan AH en de AI.
 * Eigen gegevens gaan altijd voor.
 */
export type SharedProducts = { ahSizes: Record<string, string>; labels: Record<string, { category: BudgetCategory; kind: SpendKind }> };
function loadSharedProducts(): SharedProducts {
  try {
    const data = JSON.parse(readFileSync(new URL('./data/products.json', import.meta.url), 'utf8'));
    return { ahSizes: data?.ahSizes ?? {}, labels: data?.labels ?? {} };
  } catch { return { ahSizes: {}, labels: {} }; }
}
/** Zoveel oudere aankopen per bron en per ronde krijgen alsnog hun verpakkingen (zie syncSpending). */
const SIZE_BACKFILL = 4;

export class Weekmand {
  readonly store: Store;
  readonly secrets: Secrets;
  readonly catalog: Catalog;
  readonly mock: MockShop;
  /** Zelf boodschappen doen: geen mand, wel een lijst. */
  readonly self: SelfShop;
  readonly picnic: PicnicShop;
  readonly ah: AlbertHeijn;
  readonly lidl: Lidl;
  readonly events = new EventEmitter();
  now: () => number;
  #slots: { at: number; slots: DeliverySlot[] } | null = null;
  #slotsLoading: Promise<DeliverySlot[]> | null = null;
  /** Een geforceerde "Ververs uit Picnic" die nog loopt; de webapp wacht er niet op. */
  #refreshing: Promise<Awaited<ReturnType<Weekmand['plan']>>> | null = null;
  #searchCache = new Map<string, ShopProduct>();
  #generation = 0;
  #planCache: { plan: Awaited<ReturnType<Weekmand['plan']>>; at: number; generation: number } | null = null;
  #planning: { generation: number; promise: Promise<Awaited<ReturnType<Weekmand['plan']>>> } | null = null;
  /** De laatst gelezen mand. Wijzigingen in Weekmand zelf (overslaan, extra's) hoeven Picnic niet opnieuw te lezen. */
  #cartRead: { at: number; shop: Shop; cart: ShopCart } | null = null;
  #cartEpoch = 0;
  /** De mand is net afgerekend: bij de volgende berekening de bestellingen vers lezen. */
  #checkedOut = false;
  /** Of er een mandberekening in de database staat (planSnapshot), zodat wijzigingen hem kunnen wissen. */
  #snapshot = false;
  #planRuns = 0;
  #ahImport: Promise<{ receipts: AhReceiptLog[] }> | null = null;
  #lidlImport: Promise<{ receipts: AhReceiptLog[] }> | null = null;
  /** Koppelt onbekende bonregels met de AI; gezet door de assistent als er een AI gekoppeld is. */
  receiptMatcher?: ReceiptMatcher;
  /** Deelt producten in voor het budget (categorie, nodig of extra); gezet door de assistent. */
  productClassifier?: ProductClassifier;
  /** Past een recept aan volgens een opmerking ("met kippenpoten"); gezet door de assistent. */
  recipeAdapter?: RecipeAdapter;
  /** Stelt het weekmenu samen met de AI (bekende en nieuwe gerechten); gezet door de assistent. */
  menuPlanner?: MenuPlanner;
  /** Weegt lastige productkeuzes af met de AI (welke roerbakmix bij nasi); gezet door de assistent. */
  productChooser?: ProductChooser;
  /** Kijkt automatisch gekozen producten na met de AI; gezet door de assistent. */
  linkReviewer?: LinkReviewer;
  /** Zoekt een nieuw gerecht op een receptensite (tests vervangen dit). */
  webRecipe: (query: string) => Promise<Preview | null> = query => findWebRecipe(query, this.catalog);
  /** Ontdekt nieuwe hoofdgerechten direct op receptensites (zonder AI; tests vervangen dit). */
  webDiscover: (opts: { count: number; excludeUrls: Set<string>; wishTags?: string[]; query?: string }) => Promise<WebRecipeHit[]> = opts => discoverWebRecipes(this.catalog, opts);
  /** Zoekt meerdere recepten op receptensites voor de AI-zoekassistent (tests vervangen dit). */
  webSearch: (query: string, limit?: number) => Promise<WebRecipeHit[]> = (query, limit) => findWebRecipes(query, this.catalog, { limit, excludeUrls: this.#knownWebUrls() });
  /** Leest een foto van een kassabon; gezet door de assistent. null: geen AI. */
  receiptReader?: (image: ImageInput, today: string) => Promise<ReceiptPhoto | null>;
  #spendSync: Promise<{ added: number; detailed: number; errors: string[] }> | null = null;
  /** Pauze tussen automatische Picnic-zoekopdrachten (ms). */
  searchPause = 1500;

  readonly shared: SharedProducts;

  constructor(options: { store: Store; secrets: Secrets; picnic?: PicnicShop; ah?: AlbertHeijn; lidl?: Lidl; now?: () => number; shared?: SharedProducts }) {
    this.store = options.store;
    this.shared = options.shared ?? loadSharedProducts();
    this.secrets = options.secrets;
    this.now = options.now ?? Date.now;
    this.catalog = new Catalog(this.store);
    this.mock = new MockShop(this.store, () => this.catalog.ingredients());
    this.self = new SelfShop(this.mock);
    this.picnic = options.picnic ?? new PicnicShop(this.secrets);
    this.picnic.onExpired = () => this.notify({ text: 'Je Picnic-sessie is verlopen. Meld je opnieuw aan in Weekmand (Instellingen → Picnic) om automatische aanvullingen te laten werken.', key: 'picnic-expired-' + localDate(this.now()) });
    this.picnic.onImages = images => this.#noteImages(images);
    this.ah = options.ah ?? new AlbertHeijn(this.secrets, fetch, () => this.now());
    this.ah.onExpired = () => this.notify({ text: 'De koppeling met je AH-account is verlopen. Koppel opnieuw in Weekmand (Meer → Albert Heijn) om kassabonnen en Mijn lijst te laten werken.', key: 'ah-expired-' + localDate(this.now()) });
    this.events.setMaxListeners(20);
    // Elke wijziging (menu, lijst, voorraad, mand) maakt het gedeelde overzicht verouderd.
    // De 12 uur rust na een weigering door AH geldt ook na een herstart.
    this.ah.pausedUntil = this.store.get<number>('ahPausedUntil', 0);
    this.ah.onPause = until => this.store.set('ahPausedUntil', until);
    this.lidl = options.lidl ?? new Lidl(this.secrets, fetch, () => this.now());
    this.lidl.onExpired = () => this.notify({ text: 'De koppeling met je Lidl Plus-account is verlopen. Koppel opnieuw in Weekmand (Meer → Lidl Plus) om je Lidl-bonnen te laten meetellen.', key: 'lidl-expired-' + localDate(this.now()) });
    this.lidl.pausedUntil = this.store.get<number>('lidlPausedUntil', 0);
    this.lidl.onPause = until => this.store.set('lidlPausedUntil', until);
    this.events.on('change', () => {
      this.#generation++;
      // De bewaarde mandberekening klopt niet meer.
      if (this.#snapshot) { this.store.set('planSnapshot', null); this.#snapshot = false; }
    });
    this.#migrateV1();
    // Eenmalig: ingrediënten die vroeger standaard "groente-fruit" kregen (kip als groente, kiprecept "vegetarisch").
    if (!this.store.get<boolean>('categoriesFixed1', false)) {
      const fixed = this.catalog.fixGuessedCategories();
      this.store.set('categoriesFixed1', true);
      if (fixed.ingredients || fixed.recipes) console.log(`Categorieën rechtgezet: ${fixed.ingredients} ingrediënten, ${fixed.recipes} recepten niet meer vegetarisch.`);
    }
    // Na een herstart de laatst gelezen bezorgmomenten gebruiken; ververst op de achtergrond (zie slots()).
    const slotsCache = this.store.get<{ at: number; shopMode: string; slots: DeliverySlot[] } | null>('slotsCache', null);
    if (slotsCache && slotsCache.shopMode === this.shopMode && Array.isArray(slotsCache.slots)) this.#slots = { at: slotsCache.at, slots: slotsCache.slots };
    // Na een herstart de laatste mandberekening (hooguit tien minuten oud) meteen weer gebruiken.
    const snap = this.store.get<PlanSnapshot | null>('planSnapshot', null);
    if (snap && this.now() - snap.at >= 0 && this.now() - snap.at < PICNIC_READ_INTERVAL && snap.shopMode === this.shopMode) {
      this.#planCache = { plan: snap.plan, at: snap.at, generation: this.#generation };
      this.#cartRead = { at: snap.cartAt, shop: this.shop, cart: snap.cart };
      this.#snapshot = true;
    }
  }

  notify(notice: Notice) {
    if (notice.key) {
      if (this.store.wasNotified(notice.key)) return;
      this.store.markNotified(notice.key);
    }
    this.events.emit('notify', notice);
  }
  changed() { this.events.emit('change'); }
  /** Telt elke wijziging; zo ziet bijvoorbeeld de Telegram-bot of een bericht iets veranderde. */
  get revision() { return this.#generation; }

  // ───────────── Instellingen ─────────────

  get household(): Household { return { ...defaultHousehold, ...this.store.get<Partial<Household>>('household', {}) }; }
  setHousehold(input: Partial<Household>) {
    const h = { ...this.household };
    const int = (v: unknown, min: number, max: number, label: string) => {
      check(typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max, `Ongeldige waarde voor ${label}.`);
      return v;
    };
    if (input.adults !== undefined) h.adults = int(input.adults, 1, 20, 'volwassenen');
    if (input.children !== undefined) h.children = int(input.children, 0, 20, 'kinderen');
    if (input.toddlers !== undefined) h.toddlers = int(input.toddlers, 0, 20, 'dreumesen');
    if (input.days !== undefined) h.days = int(input.days, 1, 7, 'avondmaaltijden');
    if (input.favoriteShare !== undefined) h.favoriteShare = int(input.favoriteShare, 0, 100, 'aandeel favorieten');
    if (input.budget !== undefined) {
      check(typeof input.budget === 'number' && input.budget >= 1 && input.budget <= 2000, 'Ongeldig budget.');
      h.budget = input.budget;
    }
    if (input.vegetarian !== undefined) h.vegetarian = !!input.vegetarian;
    if (input.exclude !== undefined) {
      check(Array.isArray(input.exclude) && input.exclude.length <= 50, 'Ongeldige uitsluitingen.');
      h.exclude = [...new Set(input.exclude.map(x => this.catalog.resolve(String(x))?.key ?? String(x)).filter(k => this.catalog.ingredient(k)))];
    }
    this.store.set('household', h);
    this.changed();
    return h;
  }
  get avoid(): AvoidRule[] { return this.store.get<AvoidRule[]>('avoid', []); }
  removeAvoidRule(index: number) {
    this.store.update<AvoidRule[]>('avoid', [], rules => rules.filter((_, i) => i !== index));
  }

  get shopMode(): ShopMode { return this.store.get<ShopMode>('shopMode', 'mock'); }
  setShopMode(mode: ShopMode) {
    check(mode === 'mock' || mode === 'picnic' || mode === 'self', 'Kies demo, picnic of zelf.');
    this.store.set('shopMode', mode);
    this.#slots = null;
    this.#forgetCart();
    this.changed();
  }
  get shop(): Shop { return this.shopMode === 'picnic' ? this.picnic : this.shopMode === 'self' ? this.self : this.mock; }
  #requireShop() {
    if (!this.shop.ready()) throw new Problem(409, 'Meld je eerst aan bij Picnic (Instellingen → Picnic), of schakel naar de demowinkel.');
    return this.shop;
  }

  // ───────────── Bezorging en planperiode ─────────────

  async slots(force = false): Promise<DeliverySlot[]> {
    if (!this.shop.ready()) return [];
    const cached = this.#slots;
    const age = cached ? this.now() - cached.at : Infinity;
    if (!force && age >= 0 && age < PICNIC_READ_INTERVAL) return cached!.slots;
    // Eén lezing tegelijk, ook als menu en bezorging er tegelijk om vragen.
    const load = this.#slotsLoading ??= (async () => {
      const slots = this.shop === this.mock ? await this.mock.slots(this.now()) : await this.shop.slots();
      this.#slots = { at: this.now(), slots };
      if (this.shopMode === 'picnic') this.store.set('slotsCache', { at: this.now(), shopMode: this.shopMode, slots });
      return slots;
    })().finally(() => { this.#slotsLoading = null; });
    // Verouderd maar aanwezig: dat meteen gebruiken en Picnic op de achtergrond lezen, zodat de
    // webapp nooit op Picnic wacht. Verlopen deadlines vallen in delivery() vanzelf af.
    // De demowinkel is direct; daar gewoon wachten (houdt het voorspelbaar).
    if (!force && cached && this.shopMode === 'picnic') {
      load.catch(error => console.error('Bezorgmomenten:', (error as Error).message));
      return cached.slots;
    }
    return load;
  }

  async delivery() {
    let slots: DeliverySlot[] = [];
    let error: string | null = null;
    try { slots = await this.slots(); } catch (e) { error = e instanceof Problem ? e.message : 'Bezorgmomenten niet beschikbaar.'; }
    const now = this.now();
    const open = (s: DeliverySlot) => s.available && Date.parse(s.cutOff) > now;
    const selected = slots.find(s => s.selected && Date.parse(s.cutOff) > now) ?? null;
    this.#advanceAfterOrder(slots);
    const choice = this.deliveryChoice;
    let next: DeliverySlot | null;
    if (choice) {
      // Zelf gekozen bezorgdag: het gekozen moment, anders het geselecteerde of eerste moment op die dag.
      // Heeft Picnic die dag nog niet vrijgegeven, dan is er nog geen moment (en dus nog geen deadline).
      const onDay = slots.filter(s => open(s) && localDate(Date.parse(s.windowStart)) === choice.date);
      next = onDay.find(s => s.id === choice.slotId) ?? (choice.time ? onDay.find(s => clock(s.windowStart) === choice.time) : undefined)
        ?? onDay.find(s => s.selected) ?? onDay[0] ?? null;
    } else {
      next = selected ?? slots.find(open) ?? null;
    }
    return {
      selected, next, error, planned: choice?.date ?? null,
      slots: slots.filter(open).slice(0, 120),
      cutOff: next?.cutOff ?? null,
      hoursLeft: next ? Math.round((Date.parse(next.cutOff) - now) / 36e5 * 10) / 10 : null,
    };
  }

  /** De zelf gekozen bezorgdag (en eventueel moment of tijd); vervalt vanzelf als de dag voorbij is. */
  get deliveryChoice(): { date: string; slotId?: string; time?: string } | null {
    const choice = this.store.get<{ date: string; slotId?: string; time?: string } | null>('deliveryChoice', null);
    return choice && choice.date >= localDate(this.now()) ? choice : null;
  }

  /**
   * Is de bestelling voor de bezorgdag geplaatst en de wijzigdeadline voorbij, dan plant Weekmand
   * voor dezelfde dag een week later, op dezelfde tijd. Die week blijft zo de geschiedenis; menu en
   * voorstel gaan over de volgende. Zonder eigen keuze telt de laatst geplaatste Picnic-bestelling.
   */
  #advanceAfterOrder(slots: DeliverySlot[]) {
    if (this.shopMode !== 'picnic' || !slots.length) return;
    const now = this.now();
    const openOn = (date: string) => slots.some(s => s.available && Date.parse(s.cutOff) > now && localDate(Date.parse(s.windowStart)) === date);
    const placed = this.store.get<{ orders: PlacedOrder[] } | null>('placedOrders', null)?.orders ?? [];
    const choice = this.deliveryChoice;
    let from: string;
    let time: string | undefined;
    if (choice) {
      if (openOn(choice.date)) return;
      const order = placed.find(o => localDate(Date.parse(o.windowStart)) === choice.date);
      const delivered = this.store.get<PicnicHistory | null>('picnicHistory', null)?.deliveries.some(d => d.date === choice.date);
      if (!order && !delivered && !this.store.meals(choice.date, addDays(choice.date, 6)).some(m => m.ordered)) return;
      from = choice.date;
      time = order ? clock(order.windowStart) : choice.time;
    } else {
      const last = placed.map(o => ({ date: localDate(Date.parse(o.windowStart)), time: clock(o.windowStart) }))
        .filter(o => !openOn(o.date)).sort((a, b) => b.date.localeCompare(a.date))[0];
      if (!last) return;
      ({ date: from, time } = last);
    }
    const next = addDays(from, 7);
    if (this.store.get<string | null>('advancedFrom', null) === from || next <= localDate(now)) return;
    this.store.set('advancedFrom', from);
    this.store.set('deliveryChoice', { date: next, ...(time ? { time } : {}) });
    console.log(`Bezorging van ${from} is besteld; Weekmand plant nu voor ${next}${time ? ' om ' + time : ''}.`);
    this.changed();
  }

  /**
   * Kies de volgende bezorging: een moment uit de lijst (wordt bij Picnic ook in de mand gezet) of
   * alleen een datum, als Picnic die dag nog niet vrijgeeft. Zonder keuze volgt Weekmand Picnic.
   */
  async chooseDelivery(input: { slotId?: string; date?: string }) {
    let warning: string | undefined;
    if (input.slotId) {
      const slot = (await this.slots(true)).find(s => s.id === input.slotId);
      check(slot && slot.available && Date.parse(slot.cutOff) > this.now(), 'Dit bezorgmoment is niet (meer) beschikbaar.');
      if (this.shop === this.mock) this.mock.selectSlot(slot.id);
      else {
        try { await this.picnic.selectSlot(slot.id); }
        catch (error) { warning = 'Weekmand plant vanaf deze dag, maar kon het moment niet in Picnic zetten: kies het in de Picnic-app. (' + (error as Error).message + ')'; }
      }
      this.store.set('deliveryChoice', { date: localDate(Date.parse(slot.windowStart)), slotId: slot.id });
      this.#forgetCart();
    } else {
      const today = localDate(this.now());
      check(typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date), 'Kies een datum.');
      const first = this.shopMode === 'self' ? today : addDays(today, 1);
      check(input.date >= first && input.date <= addDays(today, 60), this.shopMode === 'self' ? 'Kies een dag vanaf vandaag, binnen twee maanden.' : 'Kies een dag vanaf morgen, binnen twee maanden.');
      this.store.set('deliveryChoice', { date: input.date });
    }
    this.#slots = null;
    const moved = await this.shiftMenuToWindow();
    this.changed();
    const d = await this.delivery();
    return { planned: d.planned, slot: d.next, cutOff: d.cutOff, moved, ...(warning ? { warning } : {}),
      note: d.next ? undefined : 'Picnic heeft voor die dag nog geen bezorgmomenten vrijgegeven. Weekmand plant er alvast vanaf en pakt het moment zodra het beschikbaar is.' };
  }

  /** Geplande maaltijden vóór de bezorgdag (nog niet besteld) die naar de bezorgperiode kunnen. */
  async mealsBeforeWindow() {
    const w = await this.window();
    const today = localDate(this.now());
    return this.store.meals(today, addDays(w.start, -1)).filter(m => !m.ordered);
  }

  /**
   * Schuif die maaltijden mee naar de bezorgperiode, met behoud van volgorde en onderlinge
   * afstand waar mogelijk. Een dag met een gekozen gerecht wordt overgeslagen; een automatisch voorstel
   * maakt plaats. Geeft het aantal verplaatste terug.
   */
  async shiftMenuToWindow() {
    const meals = await this.mealsBeforeWindow();
    if (!meals.length) return 0;
    const w = await this.window();
    const days = Array.from({ length: 7 }, (_, i) => addDays(w.start, i));
    // Gekozen of goedgekeurde maaltijden in de nieuwe periode blijven staan; automatische voorstellen maken plaats.
    const taken = new Set(this.store.meals(w.start, w.end).filter(m => m.status === 'approved' || m.ordered).map(m => m.date));
    const first = meals[0].date;
    let moved = 0;
    this.store.tx(() => {
      for (const meal of meals) {
        const offset = Math.round((Date.parse(meal.date) - Date.parse(first)) / day);
        const wanted = addDays(w.start, offset);
        const target = [wanted, ...days].find(d => d >= wanted && d <= w.end && !taken.has(d)) ?? days.find(d => !taken.has(d));
        if (!target) continue;
        this.store.deleteMeal(meal.date);
        const { consumed: _c, ordered: _o, ...rest } = meal as typeof meal & { consumed?: boolean; ordered?: boolean };
        this.store.saveMeal({ ...rest, date: target });
        taken.add(target);
        moved++;
      }
    });
    this.changed();
    return moved;
  }

  clearDeliveryChoice() {
    this.store.set('deliveryChoice', null);
    this.#slots = null;
    this.changed();
  }

  /** Oude naam, voor de demoselectie in de webapp. */
  selectSlot(id: string) { return this.chooseDelivery({ slotId: id }); }

  /** De dagen waarvoor deze bestelling de avondmaaltijden levert. */
  async window() {
    const { next } = await this.delivery();
    const today = localDate(this.now());
    const deliveryDate = next ? localDate(Date.parse(next.windowStart)) : this.deliveryChoice?.date ?? addDays(today, 1);
    // Zelf boodschappen doen: vanaf de gekozen boodschappendag, anders vanaf vandaag.
    const start = this.shopMode === 'self' ? this.deliveryChoice?.date ?? today : deliveryDate > today ? deliveryDate : addDays(today, 1);
    const days = this.household.days;
    // Voorstellen vullen `days` avonden; de bestelling dekt alle geplande maaltijden in de week vanaf de bezorging.
    return { start, end: addDays(start, 6), dates: Array.from({ length: days }, (_, i) => addDays(start, i)), slot: next, deliveryDate };
  }

  // ───────────── Menu ─────────────

  #recipeView(r: Recipe) { return { id: r.id, name: r.name, tags: r.tags, minutes: r.minutes, source: r.source }; }

  async menu() {
    const w = await this.window();
    const today = localDate(this.now());
    const meals = this.store.meals(today, w.end);
    // Al bestelde dagen vóór deze bestelling hoeven niet meer gepland: die staan onder Recepten → Deze week.
    const planning = meals.filter(m => !(m.date < w.start && m.ordered));
    const byDate = new Map(planning.map(m => [m.date, m]));
    const dates = [...new Set([...planning.map(m => m.date), ...w.dates])].sort();
    const view = (meal: Meal) => {
      const recipe = this.catalog.recipe(meal.recipeId);
      return recipe ? { ...this.#recipeView(recipe), servings: meal.servings, status: meal.status, note: meal.note ?? null } : null;
    };
    return {
      window: { start: w.start, end: w.end, deliverySlot: w.slot },
      days: dates.map(date => {
        const meal = byDate.get(date);
        return { date, day: dayName(date), inOrder: date >= w.start && date <= w.end, meal: meal ? view(meal) : null };
      }),
      // Wat jullie deze week eten (tot de volgende bezorging): om te koken, niet meer om te plannen.
      thisWeek: meals.filter(m => m.date < w.start).flatMap(m => {
        const meal = view(m);
        return meal ? [{ date: m.date, day: dayName(m.date), today: m.date === today, ordered: !!m.ordered, meal }] : [];
      }),
    };
  }

  #options(key: string): ProductOption[] {
    const def = this.catalog.ingredient(key);
    if (!def) return [];
    if (this.shopMode === 'picnic') {
      const link = this.store.link(key);
      if (!link) return [];
      const variants = this.variants(key);
      return variants.length ? variants : [{ id: link.productId, name: link.name, unitQuantity: link.unitQuantity, cents: link.cents, packAmount: link.packAmount }];
    }
    const products = new Map(this.mock.products().map(p => [p.id, p]));
    return def.packs.map(p => ({ id: p.id, name: p.name, unitQuantity: products.get(p.id)?.unitQuantity ?? '', cents: p.cents, packAmount: p.amount }));
  }
  /** Voor kostenramingen: de echte koppeling als die er is, anders de democatalogus. */
  #costOptions(key: string): ProductOption[] {
    const link = this.store.link(key);
    if (link) return [{ id: link.productId, name: link.name, unitQuantity: link.unitQuantity, cents: link.cents, packAmount: link.packAmount }];
    const def = this.catalog.ingredient(key);
    return def ? def.packs.map(p => ({ id: p.id, name: p.name, unitQuantity: '', cents: p.cents, packAmount: p.amount })) : [];
  }
  recipeCost(recipe: Recipe) { return recipeCost(recipe, k => this.#costOptions(k), k => this.catalog.ingredient(k)); }

  /** Alle bron-URL's van al opgeslagen internetrecepten (voorkomt dubbele import). */
  #knownWebUrls(): Set<string> {
    const urls = new Set<string>();
    for (const r of this.catalog.recipes()) {
      const m = /^Bron:\s*(https?:\/\/\S+)/m.exec(r.steps);
      if (m) urls.add(m[1]);
    }
    return urls;
  }

  /** Sla een webrecept-preview op als 'web'-recept (of geef het bestaande recept terug als het er al is). */
  #saveWebPreview(preview: Preview): Recipe | null {
    if (preview.url) {
      const existing = this.catalog.recipes().find(r => r.steps.includes('Bron: ' + preview.url));
      if (existing) return existing;
    }
    const sameName = this.catalog.recipes().find(r => normalize(r.name) === normalize(preview.name));
    if (sameName) return sameName;
    const lines = preview.lines.filter(l => l.status !== 'overgeslagen' && l.amount > 0).slice(0, 30);
    if (lines.length < 2) return null;
    return this.catalog.addRecipe({
      name: preview.name,
      minutes: preview.minutes,
      steps: preview.steps,
      tags: [...new Set([...preview.tags.map(t => t.toLowerCase()), 'online'])].slice(0, 12),
      ingredients: lines.map(l => ({ name: l.key ? this.catalog.ingredient(l.key)?.name ?? l.name : l.name, amount: l.amount, unit: l.unit })),
    }, 'web');
  }

  /** Haal verse hoofdgerechten van het internet en sla ze op in de receptenpool (zonder AI). */
  async refreshWebRecipes(opts: { count?: number; wishTags?: string[]; query?: string } = {}): Promise<{ added: Recipe[]; sites: string[] }> {
    const excludeUrls = this.#knownWebUrls();
    const hits = await this.webDiscover({ count: opts.count ?? 8, excludeUrls, wishTags: opts.wishTags, query: opts.query }).catch(() => [] as WebRecipeHit[]);
    const added: Recipe[] = [];
    const sites = new Set<string>();
    for (const hit of hits) {
      const before = this.catalog.recipes().length;
      const saved = this.#saveWebPreview(hit.preview);
      if (saved && this.catalog.recipes().length > before) {
        added.push(saved);
        sites.add(hit.site || siteOf(hit.preview.url) || 'internet');
      }
    }
    if (added.length) this.changed();
    return { added, sites: [...sites] };
  }

  /** Zoek echte recepten op Nederlandse receptensites (voor de AI-zoekassistent). */
  async searchWebRecipes(query: string, limit = 5) {
    const q = query.trim();
    check(q.length >= 2 && q.length <= 80, 'Geef een zoekterm (minimaal 2 tekens).');
    const hits = await this.webSearch(q, Math.max(1, Math.min(8, limit)));
    return hits.map(h => ({
      name: h.preview.name,
      site: h.site,
      url: h.preview.url,
      minutes: h.preview.minutes,
      tags: h.preview.tags,
      ingredients: h.preview.lines.filter(l => l.status !== 'overgeslagen').map(l => l.name),
    }));
  }

  /** Hoeveel verse (niet recent gegeten of weggeklikte) internetrecepten klaarstaan voor het weekmenu. */
  freshWebRecipeCount() {
    const today = localDate(this.now());
    const recent = new Set(this.store.recentRecipeIds(addDays(today, -21), addDays(today, 14)));
    const rejected = this.#recentlyRejected();
    const ratings = this.#latestRatings();
    return allowedRecipes(this.catalog.recipes(), this.household, this.avoid)
      .filter(r => r.source === 'web' && !recent.has(r.id) && !rejected.has(r.id) && ratings.get(r.id)?.rating !== -1).length;
  }

  /** Is dit een eigen recept of favoriet van het huishouden (duimpje omhoog, zelf toegevoegd of Picnic)? */
  #isFavoriteOrOwn(recipe: Recipe, ratings = this.#latestRatings()): boolean {
    const rating = ratings.get(recipe.id)?.rating;
    if (rating === -1) return false;
    return rating === 1 || recipe.source === 'user' || recipe.source === 'picnic';
  }

  /**
   * Menu voorstellen voor de open dagen: standaard een mix van internetrecepten en eigen favorieten
   * (verhouding instelbaar via `household.favoriteShare`, standaard 40% favorieten / 60% internet).
   * Ingebouwde recepten worden alleen gebruikt als nood-fallback wanneer er geen internet- of
   * favoriete recepten beschikbaar zijn. Zonder wachten op een AI.
   */
  async proposeMenu(input: { wish?: string; days?: number; replace?: boolean } = {}) {
    if (input.days !== undefined) this.setHousehold({ days: input.days });
    const w = await this.window();
    const existing = this.store.meals(w.dates[0], w.dates.at(-1)!);
    const fixed: Record<string, string> = {};
    // Goedgekeurde en al bestelde gerechten blijven altijd staan.
    for (const m of existing) if (m.status === 'approved' || m.ordered || !input.replace) fixed[m.date] = m.recipeId;
    const open = w.dates.filter(d => !fixed[d]);
    const recent = this.store.recentRecipeIds(addDays(w.start, -21), w.start);
    const wishText = (input.wish ?? '').trim();
    const wish = parseWish(wishText, word => word.length > 2 ? this.catalog.resolve(word)?.key : undefined);
    const proposed = this.#recentlyProposed();
    const rejected = this.#recentlyRejected();
    const ratings = this.#latestRatings();

    const splitPools = () => {
      const all = allowedRecipes(this.#withFavorites(this.catalog.recipes()), this.household, this.avoid, wish)
        .filter(r => ratings.get(r.id)?.rating !== -1);
      const favs = all.filter(r => this.#isFavoriteOrOwn(r, ratings));
      const web = all.filter(r => r.source === 'web' && !this.#isFavoriteOrOwn(r, ratings));
      const fallback = all.filter(r => !this.#isFavoriteOrOwn(r, ratings) && r.source !== 'web');
      return { all, favs, web, fallback };
    };

    let pools = splitPools();
    const share = Math.max(0, Math.min(100, this.household.favoriteShare ?? 40));
    const wantsOnlyFavs = wish.include.includes('favoriet');
    const freshFavs = pools.favs.filter(r => !recent.includes(r.id) && !rejected.has(r.id) && !Object.values(fixed).includes(r.id));
    const favTarget = wantsOnlyFavs
      ? Math.min(open.length, pools.favs.filter(r => !rejected.has(r.id)).length)
      : Math.min(Math.round(open.length * share / 100), freshFavs.length);
    const webTarget = Math.max(0, open.length - favTarget);

    // Vul de internetpool direct aan als er te weinig verse internetrecepten klaarstaan (of bij een specifieke wens).
    const freshWeb = () => pools.web.filter(r => !recent.includes(r.id) && !proposed.has(r.id) && !rejected.has(r.id) && !Object.values(fixed).includes(r.id));
    const wishMatchesWeb = !wishText || (wish.include.length
      ? freshWeb().some(r => wish.include.some(t => r.tags.includes(t)))
      : freshWeb().some(r => normalize(r.name).includes(normalize(wishText))));
    if (open.length && webTarget > 0 && (freshWeb().length < webTarget || !wishMatchesWeb)) {
      const need = Math.max(webTarget - freshWeb().length + 3, 5);
      const query = wishText && !wish.include.includes('favoriet') ? wishText : undefined;
      await withTimeout(this.refreshWebRecipes({ count: need, wishTags: wish.include, query }), 18_000).catch(() => null);
      pools = splitPools();
    }

    // Verdeel favorieten gelijkmatig over de open dagen zodat favorieten en nieuwe internetrecepten elkaar afwisselen.
    const favDateSet = new Set<string>();
    if (favTarget > 0 && open.length > 0) {
      for (let k = 0; k < favTarget; k++) {
        favDateSet.add(open[Math.floor((k + 0.5) * open.length / favTarget)]);
      }
    }
    const favDates = open.filter(d => favDateSet.has(d));
    const webDates = open.filter(d => !favDateSet.has(d));

    const bonus = (r: Recipe) => this.#ratingBonus(r, recent) - (proposed.has(r.id) ? 2.5 : 0) - (rejected.has(r.id) ? 4 : 0);
    const pickInto = (pool: Recipe[], dates: string[], current: Record<string, string>) => {
      if (!dates.length || !pool.length) return current;
      const fixedRecipes = Object.values(current).map(id => this.catalog.recipe(id)).filter((r): r is Recipe => !!r);
      const combined = [...new Map([...fixedRecipes, ...pool].map(r => [r.id, r])).values()];
      return proposeMenu({
        recipes: combined,
        dates,
        fixed: current,
        household: this.household,
        avoid: this.avoid,
        recent,
        wish,
        costPerPortion: r => this.recipeCost(r),
        ingredient: k => this.catalog.ingredient(k),
        seed: randomUUID(),
        bonus,
      });
    };

    let chosen: Record<string, string> = { ...fixed };
    // 1. Favorieten / eigen recepten op de favorieten-dagen (eerst zonder weggeklikte).
    if (favDates.length) {
      const cleanFavs = pools.favs.filter(r => !rejected.has(r.id));
      chosen = pickInto(cleanFavs.length >= favDates.length ? cleanFavs : pools.favs, favDates, chosen);
    }
    // 2. Internetrecepten op de overige open dagen (eerst zonder weggeklikte).
    const remainingForWeb = [...webDates, ...favDates.filter(d => !chosen[d])];
    if (remainingForWeb.length && pools.web.length) {
      const cleanWeb = pools.web.filter(r => !rejected.has(r.id));
      chosen = pickInto(cleanWeb.length >= remainingForWeb.length ? cleanWeb : pools.web, remainingForWeb, chosen);
    }
    // 3. Als er nog open dagen zijn: eerst resterende eigen/favoriete recepten proberen.
    const stillOpen = open.filter(d => !chosen[d]);
    if (stillOpen.length && pools.favs.length) {
      chosen = pickInto(pools.favs, stillOpen, chosen);
    }
    // 4. Nood-fallback: ingebouwde recepten alleen wanneer internet + favorieten niet genoeg opleverden.
    const needFallback = open.filter(d => !chosen[d]);
    if (needFallback.length && pools.fallback.length) {
      chosen = pickInto(pools.fallback, needFallback, chosen);
    }

    const servings = portions(this.household);
    const added: string[] = [];
    let webCount = 0, favCount = 0, fallbackCount = 0;
    const sites = new Set<string>();
    this.store.tx(() => {
      for (const date of open) {
        const recipeId = chosen[date];
        if (!recipeId) continue;
        this.store.saveMeal({ date, recipeId, servings, status: 'proposed' });
        added.push(recipeId);
        const r = this.catalog.recipe(recipeId);
        if (!r) continue;
        if (this.#isFavoriteOrOwn(r, ratings)) favCount++;
        else if (r.source === 'web') {
          webCount++;
          const m = /^Bron:\s*(https?:\/\/\S+)/m.exec(r.steps);
          const s = siteOf(m?.[1]);
          if (s) sites.add(s);
        } else fallbackCount++;
      }
    });
    this.store.update<{ id: string; at: number }[]>('proposalHistory', [], list => [...added.map(id => ({ id, at: this.now() })), ...list].slice(0, 80));
    this.changed();

    let note: string | undefined;
    if (webCount || favCount) {
      const parts = [
        webCount ? `${webCount} van internet${sites.size ? ` (${[...sites].join(' en ')})` : ''}` : '',
        favCount ? `${favCount} uit je favorieten` : '',
      ].filter(Boolean);
      note = `Menu klaar: ${parts.join(' en ')}.` + (fallbackCount ? ` ${fallbackCount} aangevuld met ingebouwde recepten.` : '');
    }
    return { ...(await this.menu()), ...(note ? { note } : {}) };
  }

  #recentlyProposed() {
    return new Set(this.store.get<{ id: string; at: number }[]>('proposalHistory', []).filter(p => this.now() - p.at >= 0 && this.now() - p.at < 7 * day).map(p => p.id));
  }

  /**
   * Gerechten die de afgelopen drie weken zijn weggeklikt (Vervangen, of een ander gerecht op die
   * dag gezet). Die komen niet steeds terug als je nog eens op Vervangen drukt.
   */
  #recentlyRejected(days = 21) {
    return new Set(this.store.feedback(new Date(this.now() - days * day).toISOString())
      .flatMap(f => f.kind === 'meal-rejected' && f.recipeId ? [f.recipeId] : []));
  }

  /** Een gerecht weggeklikt. Een ander gerecht op de dag zetten telt alleen bij een voorstel; Vervangen altijd. */
  #reject(meal: Meal, always = false) {
    if (meal.status !== 'proposed' && !always) return;
    const recipe = this.catalog.recipe(meal.recipeId);
    this.#feedback({ at: new Date(this.now()).toISOString(), kind: 'meal-rejected', recipeId: meal.recipeId, tags: recipe?.tags ?? [], weekday: weekday(meal.date), week: isoWeek(meal.date) });
  }

  #feedback(f: Feedback) {
    this.store.addFeedback(f);
    const known = new Set(this.store.suggestions().map(s => s.id));
    const found = detectHabits(this.store.feedback(new Date(this.now() - 42 * day).toISOString()), {
      recipe: id => this.catalog.recipe(id)?.name, ingredient: key => this.catalog.ingredient(key)?.name,
    }, known);
    for (const s of found.slice(0, 1)) {
      this.store.saveSuggestion(s);
      this.notify({ text: s.text, buttons: [{ label: 'Ja, vermijden', data: `sugg:${s.id}:yes` }, { label: 'Nee', data: `sugg:${s.id}:no` }], key: 'sugg-' + s.id });
    }
  }

  /** Zet een gerecht op een dag. `day` mag 'vrijdag', 'morgen' of een datum zijn. */
  async setMeal(input: { date: string; recipeId: string; servings?: number; note?: string }) {
    const recipe = this.catalog.recipe(input.recipeId);
    check(recipe, 'Onbekend recept: ' + input.recipeId);
    check(/^\d{4}-\d{2}-\d{2}$/.test(input.date) && input.date >= localDate(this.now()), 'Kies vandaag of een dag in de toekomst.');
    const servings = input.servings ?? portions(this.household);
    check(typeof servings === 'number' && servings > 0 && servings <= 40, 'Ongeldig aantal porties.');
    const old = this.store.meal(input.date);
    if (old && old.recipeId !== recipe.id) this.#reject(old);
    this.store.saveMeal({ date: input.date, recipeId: recipe.id, servings, status: 'approved', ...(input.note ? { note: input.note.slice(0, 200) } : {}) });
    this.changed();
    const w = await this.window();
    const warning = input.date < w.start ? `Let op: ${dayName(input.date)} valt vóór de volgende bezorging (${dayName(w.start)} ${w.start}); de boodschappen hiervoor zitten niet in deze bestelling.`
      : input.date > w.end ? `Deze dag valt na deze bestelling; de boodschappen komen in een volgende bestelling.` : undefined;
    return { date: input.date, day: dayName(input.date), recipe: this.#recipeView(recipe), servings, ...(warning ? { warning } : {}) };
  }

  /** Vervang een gerecht door een ander voorstel ("liever iets anders"), optioneel met een wens. */
  async swapMeal(date: string, wish = '') {
    check(this.store.meal(date), 'Op die dag staat geen maaltijd.');
    const [swapped] = await this.#replace([date], wish);
    return { date, day: dayName(date), recipe: this.#recipeView(this.catalog.recipe(swapped.recipeId)!) };
  }

  /**
   * Gerechten vervangen door een ander voorstel: eerst verse internetrecepten (of favorieten bij
   * die wens), direct zonder AI-wachttijd; ingebouwde recepten alleen als nood-fallback.
   * Wat de afgelopen drie weken is weggeklikt, komt niet terug, tenzij er echt niets anders past.
   */
  async #replace(dates: string[], wish: string): Promise<{ date: string; recipeId: string; from: string }[]> {
    const meals = dates.map(date => { const m = this.store.meal(date); check(m, `Op ${date} staat geen gerecht.`); return m; });
    for (const m of meals) this.#reject(m, true);
    const rejected = this.#recentlyRejected();
    for (const m of meals) rejected.add(m.recipeId);
    const wishText = wish.trim();
    const parsed = parseWish(wishText, word => word.length > 2 ? this.catalog.resolve(word)?.key : undefined);

    // Vul de internetpool aan als er te weinig verse internetrecepten beschikbaar zijn (of bij een wens).
    const ratings = this.#latestRatings();
    const wantsFav = parsed.include.includes('favoriet');
    const freshWeb = allowedRecipes(this.#withFavorites(this.catalog.recipes()), this.household, this.avoid, parsed)
      .filter(r => r.source === 'web' && !rejected.has(r.id) && ratings.get(r.id)?.rating !== -1);
    if (!wantsFav && (freshWeb.length < dates.length || (wishText && !parsed.include.length))) {
      await withTimeout(this.refreshWebRecipes({ count: Math.max(dates.length + 2, 4), wishTags: parsed.include, query: wishText || undefined }), 15_000).catch(() => null);
    }

    const out: { date: string; recipeId: string; from: string }[] = [];
    for (const m of meals) {
      const recipeId = await this.#pickOther(m, parsed, rejected);
      rejected.add(recipeId);
      this.store.saveMeal({ date: m.date, recipeId, servings: m.servings, status: 'proposed' });
      out.push({ date: m.date, recipeId, from: m.recipeId });
    }
    this.store.update<{ id: string; at: number }[]>('proposalHistory', [], list => [...out.map(o => ({ id: o.recipeId, at: this.now() })), ...list].slice(0, 80));
    this.changed();
    return out;
  }

  /** Kies een ander gerecht: eerst internetrecepten (of favorieten bij die wens), dan favorieten, als laatste nood-fallback ingebouwd. */
  async #pickOther(meal: Meal, wish: ReturnType<typeof parseWish>, rejected: Set<string>): Promise<string> {
    const date = meal.date;
    const w = await this.window();
    const others = this.store.meals(addDays(date, -7), addDays(date, 7)).filter(m => m.date !== date).map(m => m.recipeId);
    const fixed = Object.fromEntries(w.dates.filter(d => d !== date).flatMap(d => {
      const m = this.store.meal(d);
      return m ? [[d, m.recipeId]] : [];
    }));
    const ratings = this.#latestRatings();
    const all = this.#withFavorites(this.catalog.recipes().filter(r => r.id !== meal.recipeId && ratings.get(r.id)?.rating !== -1));
    const web = all.filter(r => r.source === 'web' && !this.#isFavoriteOrOwn(r, ratings));
    const favs = all.filter(r => this.#isFavoriteOrOwn(r, ratings));
    const fallback = all.filter(r => r.source !== 'web' && !this.#isFavoriteOrOwn(r, ratings));
    const fixedRecipes = Object.values(fixed).map(id => this.catalog.recipe(id)).filter((r): r is Recipe => !!r);
    const recent = [...others, ...this.store.recentRecipeIds(addDays(date, -14), date)];

    const pick = (pool: Recipe[], skipRejected: boolean) => {
      const candidates = skipRejected ? pool.filter(r => !rejected.has(r.id)) : pool;
      if (!candidates.length) return undefined;
      const combined = [...new Map([...fixedRecipes, ...candidates].map(r => [r.id, r])).values()];
      return proposeMenu({
        recipes: combined, dates: [date], fixed, household: this.household, avoid: this.avoid,
        recent, wish, costPerPortion: r => this.recipeCost(r), ingredient: k => this.catalog.ingredient(k),
        seed: randomUUID(), bonus: r => this.#ratingBonus(r, others),
      })[date];
    };

    const order = wish.include.includes('favoriet') ? [favs, web, fallback] : [web, favs, fallback];
    let recipeId: string | undefined;
    for (const pool of order) {
      recipeId = pick(pool, true);
      if (recipeId) break;
    }
    if (!recipeId) {
      for (const pool of order) {
        recipeId = pick(pool, false);
        if (recipeId) break;
      }
    }
    check(recipeId, 'Geen ander passend recept gevonden.');
    return recipeId;
  }

  /**
   * Aangevinkte gerechten vervangen. Met een opmerking en een AI: een aangepast recept volgens die
   * opmerking ("met kippenpoten", "zonder paprika"). Anders een ander recept (van internet of je
   * favorieten; de opmerking geldt dan als wens, bijv. "iets met vis").
   */
  async replaceMeals(input: { dates?: unknown; note?: unknown }) {
    const dates = [...new Set(Array.isArray(input.dates) ? input.dates.map(String) : [])];
    check(dates.length >= 1 && dates.length <= 14, 'Vink één of meer gerechten aan.');
    const note = String(input.note ?? '').trim().slice(0, 300);
    for (const date of dates) check(this.store.meal(date), `Op ${date} staat geen gerecht.`);
    const results: { date: string; day: string; from: string; to: string; how: 'aangepast' | 'ander recept' }[] = [];
    const rest: string[] = [];
    for (const date of dates) {
      const meal = this.store.meal(date)!;
      const old = this.catalog.recipe(meal.recipeId);
      let adapted: AdaptedRecipe | null = null;
      if (note && old && this.recipeAdapter) {
        adapted = await this.recipeAdapter({
          name: old.name, minutes: old.minutes, steps: old.steps, tags: old.tags,
          ingredients: old.ingredients.map(i => ({ name: this.catalog.ingredient(i.key)?.name ?? i.key, amount: i.amount, unit: i.unit })),
        }, note);
      }
      if (adapted) {
        let id = slug(adapted.name) || 'recept';
        for (let n = 2; this.catalog.recipe(id); n++) id = `${slug(adapted.name).slice(0, 56)}-${n}`;
        const recipe = this.catalog.addRecipe({ ...adapted, id }, 'ai');
        await this.setMeal({ date, recipeId: recipe.id, servings: meal.servings, ...(meal.note ? { note: meal.note } : {}) });
        results.push({ date, day: dayName(date), from: old?.name ?? meal.recipeId, to: recipe.name, how: 'aangepast' });
      } else rest.push(date);
    }
    if (rest.length) {
      for (const r of await this.#replace(rest, note)) {
        results.push({ date: r.date, day: dayName(r.date), from: this.catalog.recipe(r.from)?.name ?? r.from, to: this.catalog.recipe(r.recipeId)!.name, how: 'ander recept' });
      }
    }
    return results.sort((a, b) => dates.indexOf(a.date) - dates.indexOf(b.date));
  }

  /**
   * Een gerecht zelf aanpassen: naam, bereidingstijd, ingrediënten en bereiding. Het origineel blijft
   * staan; de maaltijd krijgt een eigen versie, en die staat later ook zo onder Gegeten. Een eigen
   * versie die alleen bij deze maaltijd hoort, wordt bijgewerkt in plaats van nog eens gekopieerd.
   * Hoeveelheden komen binnen voor het aantal porties van de maaltijd.
   */
  editMeal(input: { date?: unknown; name?: unknown; minutes?: unknown; steps?: unknown; ingredients?: unknown }) {
    const date = String(input.date ?? '');
    const meal = this.store.meal(date);
    check(meal, 'Op die dag staat geen gerecht.');
    const old = this.catalog.recipe(meal.recipeId);
    const name = String(input.name ?? '').trim();
    const servings = meal.servings > 0 ? meal.servings : portions(this.household);
    const ingredients = perPerson(input.ingredients, servings);
    const own = old?.source === 'user' && old.tags.includes('aangepast') && this.store.mealDatesWithRecipe(old.id).every(d => d === date);
    const base = (slug(name) || 'recept').slice(0, 44) + '-aangepast';
    let id = own ? old!.id : base;
    for (let n = 2; !own && this.catalog.recipe(id); n++) id = `${base}-${n}`;
    const recipe = this.catalog.addRecipe({
      id, name, minutes: Number(input.minutes) || old?.minutes || 30, steps: String(input.steps ?? old?.steps ?? ''),
      // Vegetarisch rekent het recept zelf opnieuw uit; een favoriet is het origineel, niet deze versie.
      tags: [...(old?.tags ?? []).filter(t => !['favoriet', 'vegetarisch', 'aangepast'].includes(t)), 'aangepast'],
      ingredients,
    }, 'user');
    // Geen afwijzing: aanpassen is geen "liever iets anders" (dat telt mee voor het leren).
    this.store.saveMeal({ ...meal, recipeId: recipe.id, status: 'approved' });
    // Een gerecht dat al gegeten is, gaat niet nog eens van de voorraad af.
    if (meal.consumed) this.store.markConsumed(date);
    this.changed();
    return { date, day: dayName(date), recipe: this.#recipeView(recipe), copied: !own };
  }

  /**
   * Een recept zelf aanpassen, voor overal (vanuit Recepten). Een ingebouwd recept krijgt een eigen
   * versie met dezelfde id, die het vervangt; restoreRecipe zet het origineel terug. Hoeveelheden
   * komen binnen voor `servings` personen.
   */
  editRecipe(input: { id?: unknown; servings?: unknown; name?: unknown; minutes?: unknown; steps?: unknown; ingredients?: unknown }) {
    const old = this.catalog.recipe(String(input.id ?? ''));
    check(old, 'Onbekend recept.');
    const servings = Number(input.servings) > 0 ? Number(input.servings) : 1;
    const recipe = this.catalog.addRecipe({
      id: old.id, name: String(input.name ?? '').trim(), minutes: Number(input.minutes) || old.minutes, steps: String(input.steps ?? old.steps ?? ''),
      tags: old.tags.filter(t => !['favoriet', 'vegetarisch'].includes(t)), ingredients: perPerson(input.ingredients, servings),
    }, old.source === 'builtin' ? 'user' : old.source);
    this.changed();
    return { recipe: this.#recipeView(recipe), overridesBuiltin: this.catalog.isBuiltin(recipe.id) };
  }

  /** Het oorspronkelijke ingebouwde recept terugzetten (de eigen versie gaat weg). */
  restoreRecipe(id: string) {
    check(this.catalog.isBuiltin(id) && this.catalog.recipe(id)?.source !== 'builtin', 'Er is geen eigen versie om terug te zetten.');
    this.catalog.deleteRecipe(id);
    this.changed();
    return { recipe: this.#recipeView(this.catalog.recipe(id)!) };
  }

  removeMeal(date: string) {
    const meal = this.store.meal(date);
    check(meal, 'Op die dag staat geen maaltijd.');
    this.#reject(meal);
    this.store.deleteMeal(date);
    this.changed();
  }

  async approveMenu() {
    const w = await this.window();
    let count = 0;
    this.store.tx(() => {
      for (const m of this.store.meals(localDate(this.now()), w.end)) {
        if (m.status !== 'proposed') continue;
        this.store.saveMeal({ ...m, status: 'approved' });
        count++;
      }
    });
    this.changed();
    return count;
  }

  recipeDetail(id: string, servings?: number) {
    const r = this.catalog.recipe(id);
    check(r, 'Onbekend recept.');
    const n = servings ?? portions(this.household);
    return {
      ...this.#recipeView(r), steps: r.steps, servings: n, costPerPortionCents: this.recipeCost(r),
      overridesBuiltin: r.source !== 'builtin' && this.catalog.isBuiltin(r.id),
      ingredients: r.ingredients.map(i => {
        const def = this.catalog.ingredient(i.key);
        return { key: i.key, name: def?.name ?? i.key, amount: i.amount * n, unit: i.unit, text: formatAmount(i.amount * n, i.unit) + ' ' + (def?.name.toLowerCase() ?? i.key) };
      }),
    };
  }

  listRecipes(query = '', tag = '') {
    const allowed = new Set(allowedRecipes(this.catalog.recipes(), this.household, this.avoid).map(r => r.id));
    // Laatst gegeten (bestelde maaltijd die voorbij is) en laatst besteld (ook komende bestelde maaltijden).
    const ordered = this.store.orderedMeals('9999-12-31', 1000);
    const today = localDate(this.now());
    const picnic = this.store.get<Record<string, { labels: string[]; recipeId: string }>>('picnicRecipes', {});
    const labels = new Map(Object.values(picnic).map(p => [p.recipeId, p.labels]));
    const ratings = this.#latestRatings();
    return this.catalog.searchRecipes(query, tag).map(r => {
      const mine = ordered.filter(m => m.recipeId === r.id);
      return {
        ...this.#recipeView(r), allowed: allowed.has(r.id), costPerPortionCents: this.recipeCost(r),
        lastEaten: mine.find(m => m.date <= today)?.date ?? null, lastOrdered: mine[0]?.date ?? null,
        picnicLabels: labels.get(r.id) ?? [], rating: ratings.get(r.id)?.rating === 1 ? 'up' : ratings.get(r.id)?.rating === -1 ? 'down' : null,
      };
    });
  }

  // ───────────── Voorraad ─────────────

  /** Trek gegeten maaltijden af van de geschatte voorraad (eenmalig per maaltijd). */
  consumePastMeals() {
    const today = localDate(this.now());
    for (const meal of this.store.unconsumedBefore(today)) {
      const recipe = this.catalog.recipe(meal.recipeId);
      this.store.tx(() => {
        for (const i of recipe?.ingredients ?? []) {
          const item = this.store.pantryItem(i.key);
          if (!item || item.amount === null) continue;
          this.store.savePantry({ ...item, amount: Math.max(0, item.amount - i.amount * meal.servings) });
        }
        this.store.markConsumed(meal.date);
      });
    }
  }

  async pantryStatus() {
    this.consumePastMeals();
    const w = await this.window().catch(() => null);
    const planned: PlanMeal[] = w ? this.store.meals(w.start, w.end).flatMap(m => {
      const recipe = this.catalog.recipe(m.recipeId);
      return recipe ? [{ date: m.date, recipe, servings: m.servings }] : [];
    }) : [];
    const need = new Map<string, number>();
    for (const m of planned) for (const i of m.recipe.ingredients) need.set(i.key, (need.get(i.key) ?? 0) + i.amount * m.servings);
    // Ook ingrediënten die het menu nodig heeft maar die (nog) niet in de voorraad staan.
    const rows = [...this.store.pantry()];
    for (const key of need.keys()) {
      if (!rows.some(r => r.key === key) && !this.catalog.ingredient(key)?.staple) rows.push({ key, amount: null, checkedAt: null, minimum: 0 });
    }
    // Wat al in de (Picnic-)mand ligt, uit de laatst berekende mand: geen extra verzoek bij de winkel.
    const inCart = new Map<string, number>();
    for (const l of this.#planCache?.plan.lines ?? []) {
      if (l.key && l.inCartAmount) inCart.set(l.key, Math.max(inCart.get(l.key) ?? 0, l.inCartAmount));
    }
    const items = rows.map(p => {
      const def = this.catalog.ingredient(p.key);
      const s = stockState(p, this.now());
      const status = !s.known ? 'onbekend' : p.amount === 0 ? 'op' : p.minimum > 0 && p.amount! <= p.minimum ? 'bijna op' : 'ok';
      return {
        key: p.key, name: def?.name ?? p.key, category: def?.category ?? 'overig', unit: def?.unit ?? 'st',
        amount: p.amount, text: p.amount === null ? 'onbekend' : formatAmount(p.amount, def?.unit ?? 'st'),
        minimum: p.minimum, checkedAt: p.checkedAt, estimate: !s.fresh, status, neededThisOrder: need.get(p.key) ?? 0,
        inCart: inCart.get(p.key) ?? 0,
      };
    });
    return {
      items,
      low: items.filter(i => i.status === 'op' || i.status === 'bijna op').map(i => ({ key: i.key, name: i.name, status: i.status, text: i.text })),
      quick: this.quickItems().map(key => ({ key, name: this.catalog.ingredient(key)?.name ?? key })),
    };
  }

  quickItems(): string[] {
    return this.store.get<string[]>('quickItems', ['melk', 'ei', 'brood', 'boter', 'jong-belegen-plakken', 'koffie', 'wc-papier'])
      .filter(k => this.catalog.ingredient(k));
  }
  setQuickItems(keys: string[]) {
    check(Array.isArray(keys) && keys.length <= 24, 'Maximaal 24 snelknoppen.');
    this.store.set('quickItems', keys.map(k => this.catalog.resolve(String(k))?.key).filter(Boolean));
    this.changed();
  }

  /**
   * Werk de voorraad bij. Per item: een hoeveelheid (met eenheid), of een status:
   * 'op', 'bijna op', 'genoeg' (bevestigt de schatting) of 'onbekend'. Optioneel een minimum.
   */
  updatePantry(items: { name: string; amount?: number; unit?: string; status?: string; minimum?: number; minimumUnit?: string; create?: NewIngredient }[]) {
    check(Array.isArray(items) && items.length > 0 && items.length <= 60, 'Geef 1 tot 60 voorraaditems.');
    const now = new Date(this.now()).toISOString();
    const result: { name: string; text: string }[] = [];
    this.store.tx(() => {
      for (const input of items) {
        check(input && typeof input.name === 'string', 'Elk item heeft een naam.');
        const def = this.#ingredientFor(input.name, input.create);
        const item: PantryItem = this.store.pantryItem(def.key) ?? { key: def.key, amount: null, checkedAt: null, minimum: 0 };
        const amountIn = (value: number, unit?: string) => {
          check(typeof value === 'number' && value >= 0 && value < 1e6, 'Ongeldige hoeveelheid voor ' + def.name + '.');
          if (!unit) return value;
          const base = toBase(value, unit);
          check(base, 'Onbekende eenheid ' + unit + '.');
          const v = convert(base.amount, base.unit, def);
          check(v !== null, `Kan ${unit} niet omrekenen voor ${def.name}.`);
          return v;
        };
        const status = normalize(input.status ?? '');
        if (input.amount !== undefined) { item.amount = amountIn(input.amount, input.unit); item.checkedAt = now; }
        else if (status === 'op' || status === 'leeg') { item.amount = 0; item.checkedAt = now; }
        else if (status === 'bijna op') { item.amount = item.minimum || Math.min(item.amount ?? Infinity, (this.#costOptions(def.key)[0]?.packAmount ?? 1) * 0.2); item.checkedAt = now; }
        else if (['genoeg', 'vol', 'ja', 'ok'].includes(status)) {
          if (item.amount === null || item.amount === 0) item.amount = this.#costOptions(def.key)[0]?.packAmount ?? 1;
          item.checkedAt = now;
        } else if (status === 'onbekend') { item.amount = null; item.checkedAt = null; }
        if (input.minimum !== undefined) item.minimum = amountIn(input.minimum, input.minimumUnit ?? input.unit);
        this.store.savePantry(item);
        result.push({ name: def.name, text: item.amount === null ? 'onbekend' : formatAmount(item.amount, def.unit) });
      }
    });
    this.changed();
    return result;
  }

  /**
   * Een product op naam of sleutel. Kent Weekmand het niet, dan maakt `create` het aan (eenheid,
   * en eventueel de soort); zonder `create` volgt een 404, zodat de app kan vragen of het erbij moet.
   */
  #ingredientFor(name: unknown, create?: NewIngredient): IngredientDef {
    const text = String(name ?? '').trim();
    check(text, 'Welk product?');
    const def = this.catalog.ingredient(text) ?? this.catalog.resolve(text);
    if (def) return def;
    check(create && ['g', 'ml', 'st'].includes(String(create.unit)), `"${text}" is nog geen product in Weekmand.`, 404);
    check(/^[\p{L}\d' -]{2,40}$/u.test(text), 'Een nieuw product heeft een naam van 2 tot 40 letters of cijfers.');
    return this.catalog.ensureIngredient(text, create.unit as BaseUnit, categories.includes(create.category as Category) ? create.category as Category : undefined);
  }

  /** Iets is op: vanuit Home Assistant, NFC-tag, snelknop of chat. */
  markOut(name: string) { return this.updatePantry([{ name, status: 'op' }])[0]; }

  scanBarcode(code: string) {
    check(/^\d{8,14}$/.test(code), 'Ongeldige barcode.');
    const known = this.store.barcode(code);
    if (!known) return { known: false as const, code };
    const def = this.catalog.ingredient(known.key);
    check(def, 'Het gekoppelde ingrediënt bestaat niet meer.');
    const item = this.store.pantryItem(def.key) ?? { key: def.key, amount: null, checkedAt: null, minimum: 0 };
    const amount = item.amount === null ? 0 : Math.max(0, item.amount - known.amount);
    this.store.savePantry({ ...item, amount, checkedAt: new Date(this.now()).toISOString() });
    this.changed();
    return { known: true as const, code, name: known.name, ingredient: def.name, left: formatAmount(amount, def.unit), amount };
  }

  registerBarcode(input: { code: string; name: string; packAmount?: number; unit?: string; label?: string; create?: NewIngredient }) {
    check(/^\d{8,14}$/.test(input.code), 'Ongeldige barcode.');
    const def = this.#ingredientFor(input.name, input.create);
    let amount = this.#costOptions(def.key)[0]?.packAmount ?? 1;
    if (input.packAmount) {
      const base = toBase(input.packAmount, input.unit ?? def.unit);
      const v = base && convert(base.amount, base.unit, def);
      check(v, 'Kan de verpakkingsinhoud niet omrekenen.');
      amount = v;
    }
    this.store.saveBarcode({ code: input.code, key: def.key, amount, name: (input.label || def.name).slice(0, 80) });
    return this.scanBarcode(input.code);
  }

  // ───────────── Boodschappenlijst voor deze bestelling ─────────────

  get order(): OrderOptions { return this.store.get<OrderOptions>('order', { extras: [], skip: [] }); }
  #setOrder(fn: (o: OrderOptions) => OrderOptions) { this.store.update<OrderOptions>('order', { extras: [], skip: [] }, fn); this.changed(); }

  /**
   * Zet producten op de lijst voor deze bestelling. Met hoeveelheid en eenheid ('500 g gehakt')
   * wordt het een ingrediëntbehoefte; anders zoekt Weekmand het product in de winkel ('krat pils').
   */
  async addItems(items: { name: string; quantity?: number; amount?: number; unit?: string; productId?: string }[]) {
    check(Array.isArray(items) && items.length > 0 && items.length <= 25, 'Geef 1 tot 25 producten.');
    const added: Extra[] = [];
    for (const item of items) {
      check(item && typeof item.name === 'string' && item.name.trim() && item.name.length <= 100, 'Elk product heeft een naam.');
      const quantity = item.quantity ?? 1;
      check(Number.isInteger(quantity) && quantity >= 1 && quantity <= 50, 'Aantal moet 1 tot 50 zijn.');
      const def = this.catalog.resolve(item.name);
      if (def && item.amount !== undefined && item.unit) {
        const base = toBase(item.amount, item.unit);
        const amount = base && convert(base.amount, base.unit, def);
        check(amount, `Kan ${item.amount} ${item.unit} niet omrekenen voor ${def.name}.`);
        added.push({ id: randomUUID().slice(0, 8), kind: 'ingredient', key: def.key, amount, label: `${formatAmount(amount, def.unit)} ${def.name.toLowerCase()}` });
        continue;
      }
      let product = item.productId ? await this.#findProduct(item.productId, item.name) : undefined;
      if (item.productId) check(product, `Ik vind product ${item.productId} niet meer; zoek het opnieuw op.`);
      if (!product) {
        // "Kippenpoten 650 g" vindt niets; "kippenpoten" wel.
        for (const query of [item.name, baseName(item.name)]) {
          if (!query) continue;
          const results = (await this.#requireShop().search(query)).filter(p => p.available);
          for (const r of results) this.#searchCache.set(r.id, r);
          product = results[0];
          if (product) break;
        }
      }
      check(product, `Ik vind "${item.name}" niet in de ${this.shop.label.toLowerCase()}.`);
      added.push({ id: randomUUID().slice(0, 8), kind: 'product', productId: product.id, name: product.name, unitQuantity: product.unitQuantity, cents: product.cents, quantity, ...(def ? { key: def.key } : {}) });
    }
    this.#setOrder(o => ({
      ...o,
      extras: [...o.extras, ...added],
      skip: o.skip.filter(k => !added.some(a => (a.kind === 'ingredient' ? a.key : a.key ?? a.productId) === k)),
      // Weggeveegde regels blijven weg, behalve een product dat je nu zelf weer toevoegt.
      declined: (o.declined ?? []).filter(id => !added.some(a => a.kind === 'product' && a.productId === id)),
    }));
    return added.map(a => a.kind === 'product' ? `${a.quantity}× ${a.name}` : a.label);
  }

  /** Haal iets van de lijst of sla het deze bestelling over ('haal de kipfilet eruit'). */
  async removeItems(names: string[]) {
    check(Array.isArray(names) && names.length > 0 && names.length <= 25, 'Geef 1 tot 25 producten.');
    const done: string[] = [];
    const regulars = this.regulars();
    for (const name of names) {
      const query = normalize(String(name));
      const def = this.catalog.resolve(String(name));
      const order = this.order;
      const extra = order.extras.find(e => (def && (e.kind === 'ingredient' ? e.key : e.key) === def.key) || normalize(e.kind === 'product' ? e.name : e.label).includes(query));
      if (extra) {
        this.#setOrder(o => ({ ...o, extras: o.extras.filter(e => e.id !== extra.id) }));
        done.push(`${extra.kind === 'product' ? extra.name : extra.label} van de lijst gehaald`);
        continue;
      }
      const regular = regulars.find(r => r.enabled && ((def && r.key === def.key) || normalize(r.name).includes(query)));
      const key = def?.key ?? regular?.productId;
      if (!key) {
        const cart = this.shop.ready() ? (await this.#readCart(this.shop, PICNIC_READ_INTERVAL)).cart : null;
        const line = cart?.lines.find(l => normalize(l.name).includes(query));
        check(line, `Ik vind "${name}" niet op de lijst of in de mand.`);
        this.#setOrder(o => ({ ...o, skip: [...new Set([...o.skip, line.id])] }));
        done.push(`${line.name} wordt uit de mand gehaald`);
        continue;
      }
      this.#setOrder(o => ({ ...o, skip: [...new Set([...o.skip, key, ...(regular ? [regular.productId] : [])])] }));
      const auto = regular || (def && (this.store.pantryItem(def.key)?.minimum ?? 0) > 0);
      if (auto && def) this.#feedback({ at: new Date(this.now()).toISOString(), kind: 'item-removed', key: def.key, week: isoWeek(localDate(this.now())) });
      const usedBy = def ? (await this.menu()).days.filter(d => d.inOrder && d.meal && this.catalog.recipe(d.meal.id)?.ingredients.some(i => i.key === def.key)).map(d => d.meal!.name) : [];
      done.push(`${def?.name ?? regular!.name} wordt deze bestelling overgeslagen` + (usedBy.length ? ` (let op: nodig voor ${usedBy.join(', ')})` : ''));
    }
    return done;
  }

  undoSkip(key: string) { this.#setOrder(o => ({ ...o, skip: o.skip.filter(k => k !== key) })); }
  /** Een voorgestelde regel wegvegen: dit product voor deze bestelling niet aanpassen. */
  declineLine(productId: string) {
    check(typeof productId === 'string' && productId, 'Geen product.');
    this.#setOrder(o => ({ ...o, declined: [...new Set([...(o.declined ?? []), productId])] }));
    const key = this.#productKey(productId);
    // Telt mee voor het leren: steeds hetzelfde vaste product wegvegen geeft een voorstel.
    if (key && this.regulars().some(r => r.productId === productId)) this.#feedback({ at: new Date(this.now()).toISOString(), kind: 'item-removed', key, week: isoWeek(localDate(this.now())) });
  }
  undoDecline(productId: string) { this.#setOrder(o => ({ ...o, declined: (o.declined ?? []).filter(id => id !== productId) })); }
  removeExtra(id: string) { this.#setOrder(o => ({ ...o, extras: o.extras.filter(e => e.id !== id) })); }

  // ───────────── Vaste boodschappen ─────────────

  regulars(): Regular[] { return this.store.get<Regular[]>('regulars', []); }
  setRegular(input: { productId: string; enabled?: boolean; quantity?: number; name?: string; unitQuantity?: string; cents?: number }) {
    check(typeof input.productId === 'string' && input.productId, 'Kies een product.');
    this.store.update<Regular[]>('regulars', [], list => {
      const existing = list.find(r => r.productId === input.productId);
      const cached = this.#searchCache.get(input.productId);
      if (!existing) {
        check(cached || input.name, 'Zoek het product eerst op.');
        list.push({
          productId: input.productId, name: cached?.name ?? input.name!, unitQuantity: cached?.unitQuantity ?? input.unitQuantity ?? '',
          cents: cached?.cents ?? input.cents ?? 0, quantity: input.quantity ?? 1, enabled: input.enabled ?? true,
          ...(this.#productKey(input.productId, cached?.name ?? input.name) ? { key: this.#productKey(input.productId, cached?.name ?? input.name) } : {}),
        });
        return list;
      }
      if (input.enabled !== undefined) existing.enabled = !!input.enabled;
      if (input.quantity !== undefined) {
        check(Number.isInteger(input.quantity) && input.quantity >= 0 && input.quantity <= 50, 'Aantal 0 tot 50.');
        existing.quantity = input.quantity;
      }
      return list.filter(r => r.quantity > 0);
    });
    this.changed();
  }

  /** Producten die in minstens 3 weken en 60% van de weken voorkomen. */
  #deriveRegulars(history: PicnicHistory) {
    const unitCents = (i: { cents?: number; quantity: number }) => i.cents && i.quantity ? Math.round(i.cents / i.quantity) : 0;
    const weeks = new Map<string, Map<string, number>>();
    for (const d of history.deliveries) {
      const week = isoWeek(d.date);
      const lines = weeks.get(week) ?? new Map<string, number>();
      for (const o of d.orders) for (const i of o.items) lines.set(i.productId, (lines.get(i.productId) ?? 0) + i.quantity);
      weeks.set(week, lines);
    }
    const span = weeks.size;
    if (span < 3) return;
    // Nieuwste bezorging wint (naam, maat en prijs van nu).
    const info = new Map([...history.deliveries].reverse().flatMap(d => d.orders.flatMap(o => o.items.map(i => [i.productId, i] as const))));
    const counts = new Map<string, number[]>();
    for (const lines of weeks.values()) for (const [id, q] of lines) counts.set(id, [...(counts.get(id) ?? []), q]);
    this.store.update<Regular[]>('regulars', [], list => {
      for (const [id, qs] of counts) {
        if (qs.length < 3 || qs.length / span < 0.6 || list.some(r => r.productId === id)) continue;
        const sorted = [...qs].sort((a, b) => a - b);
        const item = info.get(id)!;
        const key = this.#productKey(id, item.name);
        list.push({ productId: id, name: item.name, unitQuantity: item.pack, cents: unitCents(item), quantity: sorted[Math.floor(sorted.length / 2)], enabled: false, weeks: qs.length, ...(key ? { key } : {}) });
      }
      // Zonder prijs telde een vast product als € 0,00 in het totaal: de prijs van de laatste bezorging.
      for (const r of list) if (!r.cents && info.has(r.productId)) r.cents = unitCents(info.get(r.productId)!);
      return list;
    });
  }

  // ───────────── Productkoppelingen (Picnic) ─────────────

  async searchProducts(query: string) {
    check(typeof query === 'string' && query.trim() && query.length <= 80, 'Geef een zoekterm van maximaal 80 tekens.');
    let results = await this.#requireShop().search(query.trim());
    // "kippenpoten 650 gram" vindt bij Picnic niets; "kippenpoten" wel.
    const bare = baseName(query);
    if (!results.length && bare && bare !== normalize(query)) results = await this.#requireShop().search(bare);
    for (const r of results) this.#searchCache.set(r.id, r);
    return results;
  }

  links() { return this.store.links(); }

  /** Afbeelding-id per Picnic-product, voor de productfoto's in de webapp. Blijft bewaard na een herstart. */
  #images: Record<string, string> | null = null;
  #imageMap() { return this.#images ??= this.store.get<Record<string, string>>('productImages', {}); }
  #noteImages(found: Record<string, string>) {
    const all = this.#imageMap();
    let changed = false;
    for (const [id, image] of Object.entries(found)) if (all[id] !== image) { delete all[id]; all[id] = image; changed = true; }
    if (!changed) return;
    const ids = Object.keys(all);
    for (const id of ids.slice(0, Math.max(0, ids.length - 2000))) delete all[id];
    this.store.set('productImages', all);
  }
  productImage(productId: string): string | undefined { return this.#imageMap()[productId]; }

  /** Het voorstel met de bekende productfoto's, voor de webapp. */
  withImages<T extends { lines: { productId: string }[] }>(plan: T): T {
    return { ...plan, lines: plan.lines.map(l => { const image = this.productImage(l.productId); return image ? { ...l, image } : l; }) };
  }

  /**
   * Meer over één product, voor het productvenster in de webapp: foto, merk en omschrijving van de
   * productpagina bij Picnic, en voor welk ingrediënt Weekmand het koopt (key).
   */
  async productInfo(id: string) {
    check(/^[A-Za-z0-9_-]{1,64}$/.test(id), 'Onbekend product.');
    const key = this.#productKey(id);
    const image = this.productImage(id);
    const base = { id, ...(image ? { image } : {}), ...(key ? { key } : {}) };
    if (this.shopMode !== 'picnic' || !this.picnic.ready()) return base;
    try {
      return { ...await this.picnic.product(id), ...base };
    } catch {
      return base;
    }
  }

  /** Een product dat eerder gezocht is; anders opnieuw zoeken op de naam (de zoekcache verdwijnt bij een herstart). */
  async #findProduct(productId: string, hint?: string) {
    const cached = this.#searchCache.get(productId);
    if (cached || !hint) return cached;
    for (const query of [hint, baseName(hint)]) {
      if (!query) continue;
      for (const r of await this.#requireShop().search(query)) this.#searchCache.set(r.id, r);
      if (this.#searchCache.has(productId)) return this.#searchCache.get(productId);
    }
    return undefined;
  }

  /**
   * Koppel een ingrediënt aan een gekozen product (uit search_products), ook vanuit de chat.
   * perPack: hoeveel van het ingrediënt één verpakking dekt, als de verpakking zich niet laat omrekenen
   * (een ingrediënt in stuks, een product in gram).
   */
  async linkProductFor(name: string, productId: string, options: { productName?: string; perPack?: number } = {}) {
    const def = this.catalog.resolve(name);
    check(def, `Ik ken "${name}" niet als ingrediënt.`);
    const product = await this.#findProduct(productId, options.productName ?? def.query ?? def.name);
    check(product, 'Zoek het product eerst op met search_products en gebruik het product_id daaruit.');
    return this.linkProduct(def.name, product.id, options.perPack);
  }

  linkProduct(name: string, productId: string, perPack?: number) {
    const def = this.catalog.resolve(name);
    check(def, `Ik ken "${name}" niet als ingrediënt.`);
    const product = this.#searchCache.get(productId);
    check(product, 'Zoek het product eerst op.');
    const amount = packAmount(product.unitQuantity, def) ?? (Number(perPack) > 0 && Number(perPack) < 100000 ? Number(perPack) : null);
    check(amount, `Ik kan de verpakking "${product.unitQuantity}" niet omrekenen naar ${def.unit}. Geef per_pack mee (hoeveel ${def.unit === 'st' ? 'stuks' : def.unit} één verpakking dekt) of kies een ander product.`);
    const link: ProductLink = { key: def.key, productId: product.id, name: product.name, unitQuantity: product.unitQuantity, packAmount: amount, cents: product.cents, auto: false, updatedAt: new Date(this.now()).toISOString() };
    this.store.saveLink(link);
    this.#saveVariants(def, link, [...this.#searchCache.values()]);
    this.changed();
    return link;
  }

  /** Andere maten van hetzelfde product (bijv. kippendijfilet 400 g en 800 g), met actuele prijs. */
  variants(key: string): ProductOption[] {
    return this.store.get<Record<string, { at: number; options: ProductOption[] }>>('variants', {})[key]?.options ?? [];
  }
  #saveVariants(def: IngredientDef, link: ProductLink, results: ShopProduct[]) {
    const base = baseName(link.name);
    const options: ProductOption[] = [];
    for (const r of results) {
      const amount = packAmount(r.unitQuantity, def);
      if (!amount || !(r.available || r.id === link.productId) || baseName(r.name) !== base || options.some(o => o.id === r.id) || !acceptable(def, r.name)) continue;
      options.push({ id: r.id, name: r.name, unitQuantity: r.unitQuantity, cents: r.cents, packAmount: amount, ...(r.tiers?.length ? { tiers: r.tiers } : {}) });
    }
    if (!options.some(o => o.id === link.productId)) options.unshift({ id: link.productId, name: link.name, unitQuantity: link.unitQuantity, cents: link.cents, packAmount: link.packAmount });
    const current = options.find(o => o.id === link.productId)!;
    if (current.cents !== link.cents) this.store.saveLink({ ...link, cents: current.cents, updatedAt: new Date(this.now()).toISOString() });
    this.store.update<Record<string, { at: number; options: ProductOption[] }>>('variants', {}, v => ({ ...v, [def.key]: { at: this.now(), options } }));
  }

  /**
   * Koppel ontbrekende ingrediënten automatisch aan het eerste passende Picnic-product, en ververs
   * van gekoppelde producten de maten en prijzen (aanbiedingen wisselen wekelijks). Rustig aan:
   * Picnic weigert te veel zoekopdrachten kort na elkaar.
   */
  async #ensureLinks(keys: string[], refresh = false) {
    if (this.shopMode !== 'picnic' || !this.picnic.ready()) return;
    const misses = this.store.get<Record<string, number>>('linkMisses', {});
    const variants = this.store.get<Record<string, { at: number }>>('variants', {});
    // Een automatische koppeling met een woord dat een ander product betekent (puntpaprika voor
    // paprika) opnieuw zoeken. Zelf gekozen producten blijven staan.
    for (const k of keys) {
      const link = this.store.link(k);
      const def = this.catalog.ingredient(k);
      if (link?.auto && def && !acceptable(def, link.name)) this.#dropLink(k);
    }
    const recent = (k: string) => !!misses[k] && this.now() - misses[k] < day;
    const missing = keys.filter(k => !this.store.link(k) && !recent(k)).slice(0, 12);
    // Automatisch gekozen en door de AI afgekeurd (Hollandse roerbak voor nasi): opnieuw kiezen.
    const checks = this.store.get<Record<string, LinkCheck>>('linkChecks', {});
    const rejected = keys.filter(k => {
      const link = this.store.link(k);
      return link?.auto && checks[k]?.productId === link.productId && !checks[k].fits && !recent(k);
    }).slice(0, 4);
    const stale = refresh ? keys.filter(k => this.store.link(k) && !rejected.includes(k) && this.now() - (variants[k]?.at ?? 0) > 20 * 36e5).slice(0, 6) : [];
    const asks: Ask[] = [];
    let searched = 0;
    for (const key of [...missing, ...rejected, ...stale]) {
      const def = this.catalog.ingredient(key);
      if (!def) continue;
      if (searched++ && this.searchPause) await new Promise(r => setTimeout(r, this.searchPause));
      let results: ShopProduct[];
      try {
        results = await this.picnic.search(def.query);
      } catch (error) {
        // Stoppen zonder de berekening te laten mislukken; de volgende berekening gaat verder.
        console.error('Koppelen gestopt bij', key, (error as Error).message);
        if ((error as Problem).status === 401) throw error;
        break;
      }
      for (const r of results) this.#searchCache.set(r.id, r);
      let link = this.store.link(key);
      const redo = rejected.includes(key) ? link! : undefined;
      if (!link || redo) {
        const fits = results.filter(r => r.available && packAmount(r.unitQuantity, def) && acceptable(def, r.name) && !(redo && baseName(r.name) === baseName(redo.name)));
        if (!fits.length) { misses[key] = this.now(); continue; }
        const exact = fits.find(r => exactProduct(def, r.name));
        const kinds = [...new Map(fits.map(r => [baseName(r.name), r])).values()];
        // Een echte keuze tussen verschillende producten: de AI weegt af, met de gerechten erbij.
        if (!exact && kinds.length > 1 && this.productChooser) {
          asks.push({ def, results, fits, redo, fallback: fits.find(r => this.catalog.resolve(r.name)?.key === key) ?? fits[0], candidates: kinds.slice(0, 10) });
          continue;
        }
        // Zonder AI (of zonder keuze): liefst precies dit ingrediënt ("Rode paprika"), anders het eerste dat past.
        link = this.#autoLink(def, exact ?? fits.find(r => this.catalog.resolve(r.name)?.key === key) ?? fits[0]);
      }
      this.#saveVariants(def, link, results);
    }
    if (asks.length) await this.#choose(asks, misses, checks);
    this.store.set('linkMisses', misses);
    return searched;
  }

  #autoLink(def: IngredientDef, product: ShopProduct): ProductLink {
    const link: ProductLink = { key: def.key, productId: product.id, name: product.name, unitQuantity: product.unitQuantity, packAmount: packAmount(product.unitQuantity, def)!, cents: product.cents, auto: true, updatedAt: new Date(this.now()).toISOString() };
    this.store.saveLink(link);
    return link;
  }

  /**
   * Lastige productkeuzes in één keer aan de AI voorleggen. Past volgens de AI niets, dan liever
   * geen product (het voorstel meldt het, het huishouden kiest zelf) dan een verkeerd. Zonder
   * antwoord: een nieuw ingrediënt krijgt het eerste passende product, een afgekeurd blijft staan.
   */
  async #choose(asks: Ask[], misses: Record<string, number>, checks: Record<string, LinkCheck>) {
    const request: ProductChoice[] = asks.map(a => ({
      key: a.def.key, ingredient: a.def.name, unit: a.def.unit, recipes: this.#usedIn(a.def.key), ...(a.redo ? { rejected: a.redo.name } : {}),
      candidates: a.candidates.map(c => ({ id: c.id, name: c.name, unitQuantity: c.unitQuantity, cents: c.cents })),
    }));
    const answers = await withTimeout(this.productChooser!(request), 90_000).catch(error => { console.error('Product kiezen:', (error as Error).message); return null; });
    for (const ask of asks) {
      const key = ask.def.key;
      const answer = answers?.find(a => a.key === key);
      const pick = answer?.productId ? ask.fits.find(r => r.id === answer.productId) : undefined;
      if (answer && answer.productId === null) {
        console.log(`Product voor ${ask.def.name}: geen passend gevonden (${answer.reason})`);
        if (ask.redo) this.#dropLink(key);
        misses[key] = this.now();
        continue;
      }
      const product = pick ?? (ask.redo ? undefined : ask.fallback);
      if (!product) continue;
      if (pick) {
        console.log(`Product voor ${ask.def.name}: ${pick.name}${ask.redo ? ` in plaats van ${ask.redo.name}` : ''} (${answer!.reason})`);
        checks[key] = { productId: pick.id, fits: true, reason: answer!.reason, at: this.now() };
      }
      this.#saveVariants(ask.def, this.#autoLink(ask.def, product), ask.results);
    }
    this.store.set('linkChecks', checks);
  }

  #dropLink(key: string) {
    this.store.deleteLink(key);
    this.store.update<Record<string, unknown>>('variants', {}, v => { const { [key]: _gone, ...rest } = v; return rest; });
  }

  /** In welke gerechten een ingrediënt zit: eerst wat op het menu staat, dan andere recepten. */
  #usedIn(key: string): string[] {
    const today = localDate(this.now());
    const planned = this.store.meals(today, addDays(today, 21)).flatMap(m => this.catalog.recipe(m.recipeId) ?? []);
    const names = [...planned, ...this.catalog.recipes()].filter(r => r.ingredients.some(i => i.key === key)).map(r => r.name);
    return [...new Set(names)].slice(0, 6);
  }

  /** Zijn er automatisch gekozen producten die de AI nog niet heeft nagekeken? */
  linkReviewDue() {
    if (!this.linkReviewer || this.shopMode !== 'picnic') return false;
    const checks = this.store.get<Record<string, LinkCheck>>('linkChecks', {});
    return this.store.links().some(l => l.auto && checks[l.key]?.productId !== l.productId);
  }

  /**
   * Automatisch gekozen producten één keer laten nakijken door de AI (eerst wat op het menu staat).
   * Een afgekeurd product kiest de volgende mandberekening opnieuw, met de AI. Zelf gekozen
   * producten blijven buiten schot.
   */
  async reviewLinks(limit = 25): Promise<{ reviewed: number; rejected: string[] }> {
    if (!this.linkReviewDue()) return { reviewed: 0, rejected: [] };
    const checks = this.store.get<Record<string, LinkCheck>>('linkChecks', {});
    const today = localDate(this.now());
    const planned = new Set(this.store.meals(today, addDays(today, 21)).flatMap(m => this.catalog.recipe(m.recipeId)?.ingredients.map(i => i.key) ?? []));
    const todo = this.store.links().filter(l => l.auto && checks[l.key]?.productId !== l.productId && this.catalog.ingredient(l.key))
      .sort((a, b) => Number(planned.has(b.key)) - Number(planned.has(a.key)))
      .slice(0, limit)
      .map(l => ({ link: l, item: { key: l.key, ingredient: this.catalog.ingredient(l.key)!.name, product: l.name, recipes: this.#usedIn(l.key) } }));
    const answers = await this.linkReviewer!(todo.map(t => t.item));
    if (!answers) return { reviewed: 0, rejected: [] };
    const rejected: string[] = [];
    for (const { link, item } of todo) {
      const answer = answers.find(a => a.key === item.key);
      if (!answer || this.store.link(item.key)?.productId !== link.productId) continue;
      checks[item.key] = { productId: link.productId, fits: answer.fits, reason: answer.reason, at: this.now() };
      if (!answer.fits) {
        rejected.push(`${item.ingredient}: ${item.product}`);
        console.log(`Product afgekeurd voor ${item.ingredient}: ${item.product} (${answer.reason})`);
      }
    }
    this.store.set('linkChecks', checks);
    if (rejected.length) this.changed();
    return { reviewed: todo.length, rejected };
  }

  /** Maten en aanbiedingsprijzen verversen (op de achtergrond, rustig aan). */
  async refreshPrices() {
    if (this.shopMode !== 'picnic' || !this.picnic.ready()) return 0;
    const w = await this.window();
    const keys = [...new Set(this.store.meals(w.start, w.end).flatMap(m => this.catalog.recipe(m.recipeId)?.ingredients.map(i => i.key) ?? []))]
      .filter(k => !this.catalog.ingredient(k)?.staple);
    const searched = await this.#ensureLinks(keys, true);
    if (searched) this.changed();
    return searched;
  }

  #productKey(productId: string, name?: string): string | undefined {
    if (this.shopMode !== 'picnic') return this.catalog.ingredients().find(i => i.packs.some(p => p.id === productId))?.key;
    const link = this.store.links().find(l => l.productId === productId);
    if (link) return link.key;
    const variants = this.store.get<Record<string, { options: ProductOption[] }>>('variants', {});
    const variant = Object.entries(variants).find(([, v]) => v.options.some(o => o.id === productId));
    if (variant) return variant[0];
    return name ? this.catalog.resolve(name)?.key : undefined;
  }

  // ───────────── Mand: berekenen en bijwerken ─────────────

  /** Grootboek bijwerken: nieuwe mand (na een bestelling) of handmatig verwijderde regels. */
  #syncLedger(cart: ShopCart): Ledger {
    return this.store.tx(() => {
      const ledger = this.store.get<Ledger>('ledger', { cartId: cart.id, lines: {} });
      const fresh = ledger.cartId !== cart.id || (!cart.lines.length && Object.values(ledger.lines).some(q => q > 0));
      if (fresh) {
        // Nieuwe mand: de vorige bestelling is geplaatst; de extra's zitten daarin. Bij Picnic kan dat
        // de bestelling voor deze bezorging zijn: dan blijven overgeslagen en weggeveegde producten
        // overgeslagen. plan() kijkt welke bestelling het is en begint anders opnieuw.
        this.#checkedOut = this.shopMode === 'picnic';
        const o = this.order;
        this.store.set('order', this.shopMode === 'picnic' && (o.skip.length || o.declined?.length)
          ? { extras: [], skip: o.skip, ...(o.declined?.length ? { declined: o.declined } : {}), placed: o.placed ?? '?' }
          : { extras: [], skip: [] });
        const next = { cartId: cart.id, lines: {} };
        this.store.set('ledger', next);
        return next;
      }
      const lines: Record<string, number> = {};
      for (const [id, q] of Object.entries(ledger.lines)) {
        const capped = Math.min(q, quantityOf(cart, id));
        if (capped > 0) lines[id] = capped;
      }
      const next = { cartId: cart.id, lines };
      this.store.set('ledger', next);
      return next;
    });
  }

  /**
   * De afgerekende Picnic-bestelling voor deze bezorgdag, of null. Na het afrekenen is de mand leeg,
   * maar wat besteld is komt gewoon. Bewaard; opnieuw gelezen als de bewaarde lezing ouder is dan
   * `notBefore` (de lezing van de mand), zodat mand en bestelling bij elkaar passen.
   */
  async #placedOrder(deliveryDate: string, notBefore: number, force = false): Promise<PlacedOrder | null> {
    if (this.shop !== this.picnic) return null;
    const saved = this.store.get<{ at: number; orders: PlacedOrder[] } | null>('placedOrders', null);
    let orders = saved?.orders ?? [];
    if (force || !saved || saved.at < notBefore || saved.at > this.now()) {
      try {
        orders = await this.picnic.placedOrders(orders);
        this.store.set('placedOrders', { at: this.now(), orders });
        // Onthouden wanneer ze komen: kort daarna haalt Weekmand de bezorging op voor de voorraad.
        this.store.update<{ id: string; windowEnd: string }[]>('expectedDeliveries', [], list => [
          ...orders.map(o => ({ id: o.id, windowEnd: o.windowEnd })),
          ...list.filter(e => !orders.some(o => o.id === e.id) && this.now() - Date.parse(e.windowEnd) < 3 * day),
        ].slice(0, 10));
      } catch (error) {
        // Picnic even niet bereikbaar: de vorige lezing gebruiken.
        console.error('Geplaatste bestelling:', (error as Error).message);
      }
    }
    return orders.find(o => localDate(Date.parse(o.windowStart)) === deliveryDate) ?? null;
  }

  /** Is een bestelde bezorging (bijna zeker) geweest maar nog niet bij de voorraad geteld? Dan nu ophalen. */
  deliveryImportDue() {
    const applied = new Set(this.store.get<string[]>('appliedDeliveries', []));
    const now = this.now();
    return this.store.get<{ id: string; windowEnd: string }[]>('expectedDeliveries', [])
      .some(e => !applied.has(e.id) && now > Date.parse(e.windowEnd) + 15 * 60_000 && now - Date.parse(e.windowEnd) < 3 * day);
  }

  /** De afgerekende bestelling voor de komende bezorging, uit de laatste lezing (zonder verzoek aan Picnic). */
  async placedOrderInfo() {
    const found = await this.#storedPlacedOrder();
    return found ? placedView(found) : null;
  }

  /**
   * Overslaan en wegvegen horen bij één bestelling. Is de afgerekende bestelling voor deze bezorging,
   * dan blijven ze gelden; is die bezorging voorbij (of was het een andere), dan begint de lijst opnieuw.
   */
  #settleOrder(placed: PlacedOrder | null) {
    const o = this.order;
    if (o.placed === undefined || o.placed === placed?.id) return;
    this.store.set('order', o.placed === '?' && placed ? { ...o, placed: placed.id } : { extras: o.extras, skip: [] });
  }

  /** De mand lezen, of binnen `maxAge` ms de vorige lezing hergebruiken. */
  async #readCart(shop: Shop, maxAge = 0): Promise<{ cart: ShopCart; at: number }> {
    const c = this.#cartRead;
    const age = c ? this.now() - c.at : Infinity;
    if (c && c.shop === shop && age >= 0 && age < maxAge) return c;
    const epoch = this.#cartEpoch;
    const cart = await shop.readCart();
    const read = { at: this.now(), shop, cart };
    // Schreef Weekmand tijdens het lezen naar de mand, dan is deze lezing al verouderd: niet bewaren.
    if (epoch === this.#cartEpoch) this.#cartRead = read;
    return read;
  }
  /** Na een schrijfactie op de mand (of een ander bezorgmoment) de mand opnieuw lezen. */
  #forgetCart() {
    this.#cartRead = null;
    this.#cartEpoch++;
    if (this.#snapshot) { this.store.set('planSnapshot', null); this.#snapshot = false; }
  }

  /** cartMaxAge: een eerdere lezing van de Picnic-mand mag zo oud zijn (ms); standaard altijd vers. */
  async plan(options: { cartMaxAge?: number } = {}): Promise<Plan & { id: string; window: { start: string; end: string }; cartReadAt: string; meals: { date: string; day: string; name: string; servings: number }[];
    /** De al afgerekende bestelling voor deze bezorging (alleen Picnic). */
    placed?: { id: string; date: string; windowStart: string; totalCents: number; count: number } }> {
    const shop = this.#requireShop();
    const generation = this.#generation;
    const run = ++this.#planRuns;
    this.consumePastMeals();
    const w = await this.window();
    const meals: PlanMeal[] = this.store.meals(w.start, w.end).flatMap(m => {
      const recipe = this.catalog.recipe(m.recipeId);
      return recipe ? [{ date: m.date, recipe, servings: m.servings }] : [];
    });
    const keys = new Set([...meals.flatMap(m => m.recipe.ingredients.map(i => i.key)), ...this.store.pantry().filter(p => p.minimum > 0).map(p => p.key),
      ...this.order.extras.flatMap(e => e.kind === 'ingredient' ? [e.key] : [])]);
    await this.#ensureLinks([...keys].filter(k => !this.catalog.ingredient(k)?.staple || (this.store.pantryItem(k)?.amount === 0)));
    const { cart, at: cartAt } = await this.#readCart(shop, options.cartMaxAge);
    this.#rememberCartRecipes(cart);
    const ledger = this.#syncLedger(cart);
    // Bestellingen lezen zoals de mand: even vers. Net afgerekend en nog onbekend welke bestelling: nu.
    const force = this.#checkedOut || this.order.placed === '?';
    this.#checkedOut = false;
    const placed = await this.#placedOrder(w.deliveryDate, cartAt, force);
    this.#settleOrder(placed);
    const plan = buildPlan({
      meals, household: this.household, pantry: this.store.pantry(), order: this.order, regulars: this.regulars(), avoid: this.avoid,
      cart, ledger: ledger.lines, ordered: placed?.lines, ingredient: k => this.catalog.ingredient(k), options: k => this.#options(k),
      productKey: (id, name) => this.#productKey(id, name), now: this.now(),
    });
    const id = randomUUID();
    const result = {
      ...plan, id, window: { start: w.start, end: w.end }, computedAt: new Date(this.now()).toISOString(), cartReadAt: new Date(cartAt).toISOString(),
      meals: meals.map(m => ({ date: m.date, day: dayName(m.date), name: m.recipe.name, servings: m.servings })),
      ...(placed ? { placed: placedView(placed) } : {}),
    };
    // Is intussen een nieuwere berekening gestart, dan bewaart die het overzicht; deze mag hem niet overschrijven.
    if (run === this.#planRuns) {
      this.store.set('review', { id, createdAt: this.now(), plan } satisfies StoredReview);
      this.#planCache = { plan: result, at: this.now(), generation };
      // Bewaren voor na een herstart, maar alleen als er tijdens het rekenen niets veranderde.
      if (generation === this.#generation) {
        this.store.set('planSnapshot', { at: this.now(), shopMode: this.shopMode, plan: result, cart, cartAt } satisfies PlanSnapshot);
        this.#snapshot = true;
      }
    }
    return result;
  }

  /**
   * Het gedeelde overzicht voor het hele huishouden: het bewaarde overzicht als er sindsdien niets
   * veranderd is en het jonger is dan `maxAge` (voor wijzigingen in de Picnic-app zelf), anders
   * opnieuw berekenen. Gelijktijdige verzoeken wachten op dezelfde berekening.
   */
  async currentPlan(maxAge = PICNIC_READ_INTERVAL) {
    const cache = this.#planCache;
    const generation = this.#generation;
    if (cache && cache.generation === generation && this.now() - cache.at >= 0 && this.now() - cache.at < maxAge) return cache.plan;
    // Een lopende berekening van vóór de laatste wijziging telt niet: die mist de wijziging.
    if (this.#planning?.generation !== generation) {
      // Alleen iets in Weekmand veranderd: de mand van de vorige berekening is nog goed (tot maxAge).
      const promise = this.plan({ cartMaxAge: maxAge }).finally(() => { if (this.#planning?.promise === promise) this.#planning = null; });
      this.#planning = { generation, promise };
    }
    return this.#planning.promise;
  }

  /** "Ververs uit Picnic": mand en bezorgmomenten vers lezen. Gelijktijdige verzoeken delen één lezing. */
  refreshPlan() {
    return this.#refreshing ??= (async () => {
      await this.slots(true).catch(() => []);
      return this.plan();
    })().finally(() => { this.#refreshing = null; });
  }

  /**
   * Voor de webapp: hooguit `waitMs` wachten. Is het voorstel dan nog niet klaar (Picnic is traag of
   * er moeten producten gezocht worden), dan het vorige voorstel met `refreshing: true`; het rekenen
   * loopt door en de app vraagt het zo nog eens op.
   */
  async planForUi(force = false, waitMs = 1500) {
    const work = force || this.#refreshing ? this.refreshPlan() : this.currentPlan();
    const previous = this.#planCache?.plan;
    if (!previous) return { plan: await work, refreshing: false };
    const settled = work.then(plan => ({ plan }), (error: unknown) => ({ error }));
    const timer = new Promise<null>(resolve => { const t = setTimeout(resolve, waitMs, null); t.unref?.(); });
    const done = await Promise.race([settled, timer]);
    if (!done) {
      settled.then(r => { if ('error' in r) console.error('Voorstel bijwerken:', (r.error as Error)?.message); });
      return { plan: previous, refreshing: true };
    }
    if ('error' in done) throw done.error;
    return { plan: done.plan, refreshing: false };
  }

  /** Breng de mand naar het goedgekeurde overzicht. Herhaalbaar en veilig bij tussentijdse wijzigingen. */
  async applyPlan(id: string) {
    if (this.store.get<string[]>('doneReviews', []).includes(id)) return { applied: {}, already: true, summary: 'De mand was al bijgewerkt.' };
    const review = this.store.get<StoredReview | null>('review', null);
    check(review && review.id === id, 'Dit overzicht is niet meer actueel. Bereken de mand opnieuw.', 409);
    if (review.done) return { applied: {}, already: true, summary: 'De mand was al bijgewerkt.' };
    // Vers lezen en vergelijken hieronder is de echte controle; dit vangt alleen hele oude overzichten.
    check(this.now() - review.createdAt <= 2 * PICNIC_READ_INTERVAL, 'Dit overzicht is ouder dan een dag. Ververs het uit Picnic.', 409);
    const fresh = await this.plan();
    check(JSON.stringify(fresh.target) === JSON.stringify(review.plan.target) && fresh.cartId === review.plan.cartId,
      'De mand of het menu is intussen veranderd. Bekijk het nieuwe overzicht.', 409);
    const names = new Map(fresh.lines.map(l => [l.productId, l.product]));
    this.#forgetCart();
    const { applied } = await applyChange(this.shop, { cartId: fresh.cartId, before: fresh.before, target: fresh.target }, (productId, delta) => {
      this.store.update<Ledger>('ledger', { cartId: fresh.cartId, lines: {} }, l => ({ ...l, lines: { ...l.lines, [productId]: Math.max(0, (l.lines[productId] ?? 0) + delta) } }));
    }).finally(() => this.#forgetCart());
    this.store.set('review', { id: fresh.id, createdAt: this.now(), plan: fresh, done: true } satisfies StoredReview);
    this.store.update<string[]>('doneReviews', [], ids => [id, fresh.id, ...ids].slice(0, 20));
    // Deze maaltijden zijn nu echt besteld: ze komen in de receptgeschiedenis.
    this.store.markOrdered(fresh.meals.map(m => m.date));
    const parts = Object.entries(applied).map(([pid, d]) => `${d > 0 ? '+' : ''}${d} ${names.get(pid) ?? pid}`);
    this.changed();
    this.events.emit('applied', applied);
    return { applied, already: false, summary: parts.length ? 'Mand bijgewerkt: ' + parts.join(', ') : 'De mand was al in orde.' };
  }

  /** De Picnic-mand zoals het voorstel hem ziet: dezelfde lezing, zodat lijst en voorstel kloppen. */
  async cart(maxAge = PICNIC_READ_INTERVAL) {
    const shop = this.#requireShop();
    const { cart } = await this.#readCart(shop, maxAge);
    this.#rememberCartRecipes(cart);
    const ledger = this.#syncLedger(cart);
    const context = await this.#lineContext();
    // Na het afrekenen is de mand leeg: dan de geplaatste bestelling voor deze bezorging laten zien.
    const placed = cart.lines.length ? null : await this.#storedPlacedOrder();
    return {
      shop: shop.label, id: cart.id, totalCents: cart.totalCents,
      categories: budgetCategories.map(c => ({ key: c.key, label: c.label })),
      lines: cart.lines.map(l => {
        const byWeekmand = ledger.lines[l.id] ?? 0;
        // Voor regels van Weekmand: het ingrediënt, zodat je in de webapp een ander product kunt kiezen.
        const key = byWeekmand ? this.#productKey(l.id) : undefined;
        return { ...l, byWeekmand, ...(key ? { key } : {}), ...context(l.id, l.name) };
      }),
      ...(placed ? { placed: { ...placedView(placed), lines: placed.lines.map(l => ({ ...l, byWeekmand: 0, ...context(l.id, l.name) })) } } : {}),
    };
  }

  /**
   * Bij welke gerechten en welke afdeling een product hoort, voor de mand per gerecht of per afdeling.
   * Geldt voor alles in de mand: wat Weekmand toevoegde en wat je zelf in Picnic legde.
   */
  async #lineContext() {
    const w = await this.window();
    const byKey = new Map<string, { date: string; day: string; name: string }[]>();
    for (const m of this.store.meals(w.start, w.end)) {
      const recipe = this.catalog.recipe(m.recipeId);
      if (!recipe) continue;
      for (const i of recipe.ingredients) {
        const list = byKey.get(i.key) ?? [];
        if (!list.some(x => x.date === m.date)) list.push({ date: m.date, day: dayName(m.date), name: recipe.name });
        byKey.set(i.key, list);
      }
    }
    const regulars = new Set(this.regulars().filter(r => r.enabled).map(r => r.productId));
    const extras = new Set(this.order.extras.flatMap(e => e.kind === 'product' ? [e.productId] : []));
    const label = this.#labeler();
    return (id: string, name: string) => {
      const ingredient = this.#productKey(id, name);
      const def = ingredient ? this.catalog.ingredient(ingredient) : undefined;
      return {
        ...(ingredient ? { ingredient } : {}),
        meals: ingredient ? (byKey.get(ingredient) ?? []).sort((a, b) => a.date.localeCompare(b.date)) : [],
        category: def ? categoryFromCatalog(def.category) : label(name)?.category ?? 'overig',
        ...(regulars.has(id) ? { regular: true } : {}), ...(extras.has(id) ? { extra: true } : {}),
      };
    };
  }

  /** De bewaarde lezing van de geplaatste bestelling voor de komende bezorging (geen verzoek aan Picnic). */
  async #storedPlacedOrder() {
    if (this.shop !== this.picnic) return null;
    const { deliveryDate } = await this.window();
    return this.store.get<{ at: number; orders: PlacedOrder[] } | null>('placedOrders', null)?.orders
      .find(o => localDate(Date.parse(o.windowStart)) === deliveryDate) ?? null;
  }

  /** Picnic-recepten in de mand onthouden: na de bestelling zijn dat "bestelde" recepten. */
  #rememberCartRecipes(cart: ShopCart) {
    if (!cart.recipes?.length) return;
    this.store.update<Record<string, string>>('picnicCartRecipes', {}, seen => {
      for (const r of cart.recipes!) seen[r.id] = localDate(this.now());
      return seen;
    });
  }

  /** Bewaarde, eigen en bestelde Picnic-recepten ophalen en als Weekmand-recept opslaan. */
  async importPicnicRecipes() {
    check(this.picnic.ready(), 'Meld je eerst aan bij Picnic.');
    return importPicnicRecipes(this);
  }

  /** Recept van een website ophalen en omrekenen, nog zonder op te slaan. */
  async previewRecipeFromUrl(url: string) {
    check(typeof url === 'string' && url.length <= 2000, 'Geef een link naar een recept.');
    const page = await fetchPage(url);
    const recipe = extractRecipe(page.html, page.url);
    check(recipe, 'Op deze pagina staat geen leesbaar recept. Probeer de link van de receptpagina zelf.', 422);
    return previewRecipe(recipe, this.catalog);
  }

  /** Een geplakte ingrediëntenlijst omrekenen, nog zonder op te slaan. */
  previewRecipeFromText(input: { name?: unknown; servings?: unknown; text?: unknown }) {
    return previewRecipe(recipeFromText(input), this.catalog);
  }

  /** Een (eventueel aangepast) voorbeeld opslaan als recept. */
  saveImportedRecipe(preview: Preview, skip: string[] = []) {
    check(preview && Array.isArray(preview.lines), 'Geen recept om op te slaan.');
    const lines = preview.lines.filter(l => l.status !== 'overgeslagen' && !skip.includes(l.original) && l.amount > 0).slice(0, 30);
    check(lines.length, 'Kies minstens één ingrediënt.');
    const recipe = this.catalog.addRecipe({
      name: String(preview.name), tags: [...(preview.tags ?? []), ...(preview.url ? ['online'] : [])], minutes: Number(preview.minutes) || 30, steps: String(preview.steps ?? ''),
      ingredients: lines.map(l => ({ name: l.key ? this.catalog.ingredient(l.key)?.name ?? l.name : l.name, amount: l.amount, unit: l.unit })),
    }, 'web');
    this.changed();
    return recipe;
  }

  /** Opgehaalde Picnic-recepten voor de receptentab. */
  picnicRecipes() {
    const known = this.store.get<Record<string, { labels: string[]; recipeId: string; name: string }>>('picnicRecipes', {});
    return Object.values(known).flatMap(k => {
      const r = this.catalog.recipe(k.recipeId);
      return r ? [{ id: r.id, name: r.name, minutes: r.minutes, labels: k.labels }] : [];
    }).sort((a, b) => a.name.localeCompare(b.name, 'nl'));
  }

  /** Demo: bestelling plaatsen en meteen leveren. De voorraad krijgt de geleverde producten erbij. */
  async completeDemoOrder() {
    check(this.shop === this.mock, 'Alleen in de demowinkel. Bij Picnic rond je de bestelling af in de Picnic-app.');
    const w = await this.window();
    this.store.markOrdered(this.store.meals(w.start, w.end).map(m => m.date));
    this.#forgetCart();
    const lines = await this.mock.checkout();
    this.#addDelivered(lines.map(l => ({ productId: l.id, name: l.name, unitQuantity: l.unitQuantity, quantity: l.quantity })));
    this.store.set('ledger', { cartId: (await this.mock.readCart()).id, lines: {} });
    this.store.set('order', { extras: [], skip: [] });
    this.#slots = null;
    this.changed();
    return lines.length;
  }

  /** Tel geleverde producten bij de voorraad. Geeft terug wat geteld is en wat niet herkend werd. */
  #addDelivered(lines: { productId: string; name: string; unitQuantity: string; quantity: number }[]) {
    const now = new Date(this.now()).toISOString();
    const counted: string[] = [];
    const unmatched: string[] = [];
    this.store.tx(() => {
      for (const line of lines) {
        const key = this.#productKey(line.productId, line.name);
        const def = key ? this.catalog.ingredient(key) : undefined;
        const pack = def ? (this.shopMode !== 'picnic' ? def.packs.find(p => p.id === line.productId)?.amount : packAmount(line.unitQuantity, def)) : undefined;
        if (!def || !pack) { unmatched.push(`${line.quantity}× ${line.name}`); continue; }
        const item = this.store.pantryItem(def.key) ?? { key: def.key, amount: null, checkedAt: null, minimum: 0 };
        this.store.savePantry({ ...item, amount: (item.amount ?? 0) + pack * line.quantity, checkedAt: now });
        counted.push(`${line.quantity}× ${line.name} → ${def.name}`);
      }
    });
    return { counted, unmatched };
  }

  /**
   * Voorraad opnieuw opbouwen: alle hoeveelheden leeg (minimums blijven), de laatste Picnic-levering
   * tellen en maaltijden die sindsdien gegeten zijn eraf halen. Wat niet geleverd is wordt "onbekend".
   */
  rebuildPantryFromLastDelivery() {
    const history = this.store.get<PicnicHistory | null>('picnicHistory', null);
    const last = history?.deliveries?.[0];
    check(last, 'Er is nog geen Picnic-levering opgehaald. Meld je aan bij Picnic en haal de leveringen op.');
    this.store.tx(() => {
      for (const p of this.store.pantry()) this.store.savePantry({ ...p, amount: null, checkedAt: null });
    });
    const result = this.#addDelivered(last.orders.flatMap(o => o.items.map(i => ({ productId: i.productId, name: i.name, unitQuantity: i.pack, quantity: i.quantity }))));
    // Maaltijden van na de levering die al gegeten zijn, gaan er weer af.
    const today = localDate(this.now());
    let eaten = 0;
    for (const meal of this.store.meals(last.date, addDays(today, -1))) {
      const recipe = this.catalog.recipe(meal.recipeId);
      for (const i of recipe?.ingredients ?? []) {
        const item = this.store.pantryItem(i.key);
        if (item?.amount) this.store.savePantry({ ...item, amount: Math.max(0, item.amount - i.amount * meal.servings) });
      }
      this.store.markConsumed(meal.date);
      eaten++;
    }
    this.changed();
    return { delivery: last.date, counted: result.counted, unmatched: result.unmatched, mealsSubtracted: eaten };
  }

  /** Haal recente Picnic-leveringen op; nieuwe leveringen gaan in de voorraad. */
  async importHistory() {
    const history = await this.picnic.history(this.now());
    this.store.set('picnicHistory', history);
    // Het budget krijgt de regels met prijzen meteen mee; oudere bezorgingen haalt syncSpending op.
    for (const d of history.deliveries) {
      const items = d.orders.flatMap(o => o.items);
      const id = 'picnic:' + d.id;
      if (!items.length || items.some(i => typeof i.cents !== 'number') || this.store.spend(id)?.lines) continue;
      const prev = this.store.spend(id);
      this.store.saveSpend({ ...prev, id, source: 'picnic', date: d.date, totalCents: d.paidCents ?? d.totalCents,
        lines: items.map(i => ({ name: i.name, quantity: i.quantity, cents: i.cents!, ...(i.pack ? { pack: i.pack } : {}) })), sized: true, ...(d.savingsCents ? { savingsCents: d.savingsCents } : {}) });
    }
    const since = this.store.get<string | null>('trackingSince', null) ?? this.store.update<string | null>('trackingSince', null, () => localDate(this.now()));
    const applied = new Set(this.store.get<string[]>('appliedDeliveries', []));
    let added = 0;
    for (const d of history.deliveries) {
      if (applied.has(d.id) || d.date < since!) continue;
      this.#addDelivered(d.orders.flatMap(o => o.items.map(i => ({ productId: i.productId, name: i.name, unitQuantity: i.pack, quantity: i.quantity }))));
      applied.add(d.id);
      added++;
    }
    this.store.set('appliedDeliveries', [...applied].slice(-100));
    this.#deriveRegulars(history);
    this.changed();
    return { deliveries: history.deliveries.length, addedToPantry: added };
  }

  // ───────────── Boodschappenlijst (zelf boodschappen doen) ─────────────

  /**
   * De boodschappenlijst uit het voorstel: alles wat Weekmand wil kopen, met de afdeling erbij
   * (de webapp groepeert), en per gerecht welke ingrediënten op de lijst staan en welke je al hebt.
   * Werkt in elke winkelstand; zonder Picnic is dit de plek waar je boodschappen staan.
   */
  async shoppingList() {
    const plan = await this.currentPlan();
    const checked = this.#listChecked();
    const items: { id: string; key?: string; name: string; amount: string; category: string; why: string; checked: boolean }[] = [];
    for (const l of plan.lines) {
      if (!(l.add > 0) || l.declined) continue;
      const key = l.key ?? this.#productKey(l.productId, l.product);
      const def = key ? this.catalog.ingredient(key) : undefined;
      items.push({
        id: l.productId, ...(key ? { key } : {}), name: def?.name ?? l.product,
        amount: l.unitQuantity ? (l.add > 1 ? `${l.add} × ${l.unitQuantity}` : l.unitQuantity) : `${l.add}×`,
        // Vaste boodschappen en losse producten zonder ingrediënt: een eigen groep.
        category: l.key && def ? def.category : 'vast', why: l.reason, checked: checked.has(l.productId),
      });
    }
    // Zonder passende verpakking (bijv. een zelf toegevoegd product): de hoeveelheid uit de recepten.
    const w = await this.window();
    const stored = this.store.meals(w.start, w.end).flatMap(m => {
      const recipe = this.catalog.recipe(m.recipeId);
      return recipe ? [{ date: m.date, recipe, servings: m.servings }] : [];
    });
    const needs = mealNeeds(stored);
    for (const m of plan.missing) {
      const def = this.catalog.ingredient(m.key);
      const need = needs.get(m.key)?.amount ?? 0;
      const stock = this.store.pantryItem(m.key)?.amount ?? 0;
      const id = 'key:' + m.key;
      items.push({ id, key: m.key, name: m.name, amount: def && need > stock ? formatAmount(need - stock, def.unit) : '', category: def?.category ?? 'vast', why: needs.get(m.key)?.meals.join(', ') ?? '', checked: checked.has(id) });
    }
    const onList = new Map<string, typeof items[number]>();
    for (const i of items) if (i.key && !onList.has(i.key)) onList.set(i.key, i);
    const meals = stored.map(m => ({
      date: m.date, day: dayName(m.date), name: m.recipe.name, servings: m.servings,
      ingredients: m.recipe.ingredients.map(i => {
        const def = this.catalog.ingredient(i.key);
        const item = onList.get(i.key);
        return { key: i.key, name: def?.name ?? i.key, amount: def ? formatAmount(i.amount * m.servings, def.unit) : '', ...(item ? { id: item.id, checked: item.checked } : { have: true }) };
      }),
    }));
    return { date: w.start, mode: this.shopMode, items, meals, questions: plan.questions };
  }

  /** Afgevinkt in de winkel; geldt anderhalve dag, zodat de lijst van volgende week weer leeg begint. */
  #listChecked() {
    const all = this.store.get<Record<string, number>>('listChecked', {});
    return new Set(Object.entries(all).filter(([, at]) => this.now() - at < 36 * 36e5).map(([id]) => id));
  }

  checkListItem(id: string, checked: boolean) {
    check(typeof id === 'string' && id.length > 0 && id.length <= 120, 'Welk product?');
    this.store.update<Record<string, number>>('listChecked', {}, all => {
      const fresh = Object.fromEntries(Object.entries(all).filter(([, at]) => this.now() - at < 36 * 36e5));
      if (checked) fresh[id] = this.now(); else delete fresh[id];
      return fresh;
    });
    // Geen 'change': een vinkje verandert het voorstel niet (en mag Picnic niet opnieuw laten lezen).
    return { id, checked };
  }

  clearListChecks() {
    this.store.set('listChecked', {});
  }

  // ───────────── Albert Heijn: Mijn lijst en kassabonnen ─────────────

  ahStatus() {
    return {
      linked: this.ah.linked, linkedAt: this.ah.linkedAt, loginUrl: AH_LOGIN_URL,
      lastSync: this.store.get<number>('ahLastSync', 0) || null,
      receipts: this.store.get<AhReceiptLog[]>('ahReceiptLog', []).slice(0, 5),
      unmatched: this.unmatchedReceiptLines('ah'),
    };
  }

  async linkAh(text: string) {
    await this.ah.link(text);
    // Bonnen van de afgelopen drie dagen tellen mee; oudere zitten al in de voorraad (of zijn op).
    if (!this.store.get<string | null>('ahSince', null)) this.store.set('ahSince', addDays(localDate(this.now()), -3));
    this.changed();
    return this.ahStatus();
  }

  unlinkAh() {
    this.ah.unlink();
    this.changed();
  }

  // ───────────── Lidl Plus: kassabonnen ─────────────

  lidlStatus() {
    const linked = this.lidl.linked;
    return {
      linked, linkedAt: this.lidl.linkedAt, loginUrl: linked ? null : this.lidl.loginUrl(),
      lastSync: this.store.get<number>('lidlLastSync', 0) || null,
      receipts: this.store.get<AhReceiptLog[]>('lidlReceiptLog', []).slice(0, 5),
      unmatched: this.unmatchedReceiptLines('lidl'),
    };
  }

  async linkLidl(text: string) {
    await this.lidl.link(text);
    // Zoals bij AH: bonnen van de afgelopen drie dagen tellen bij de voorraad; het budget krijgt ze allemaal.
    if (!this.store.get<string | null>('lidlSince', null)) this.store.set('lidlSince', addDays(localDate(this.now()), -3));
    this.changed();
    return this.lidlStatus();
  }

  unlinkLidl() {
    this.lidl.unlink();
    this.changed();
  }

  /** Nieuwe Lidl-bonnen ophalen en de producten bij de voorraad tellen (elke bon één keer). */
  importLidlReceipts() {
    this.#lidlImport ??= this.#importLidlReceipts().finally(() => { this.#lidlImport = null; });
    return this.#lidlImport;
  }

  async #importLidlReceipts() {
    check(this.lidl.linked, 'Koppel eerst je Lidl Plus-account (Meer → Lidl Plus).', 409);
    const since = this.store.get<string | null>('lidlSince', null) ?? addDays(localDate(this.now()), -3);
    const applied = new Set(this.store.get<string[]>('lidlAppliedReceipts', []));
    const { tickets } = await this.lidl.tickets(1);
    const fresh = tickets.filter(t => t.date && !applied.has(t.id) && t.date >= since).reverse().slice(0, 5);
    const done: AhReceiptLog[] = [];
    for (const ticket of fresh) {
      if (done.length && this.searchPause) await new Promise(r => setTimeout(r, this.searchPause));
      const detail = await this.lidl.ticket(ticket.id);
      const date = detail.date || ticket.date;
      const totalCents = detail.totalCents ?? ticket.totalCents;
      // Al als foto ingevoerd: dan staan de producten al in de voorraad (of bewust niet).
      const photo = totalCents !== null && this.#lidlPhoto(date, totalCents);
      this.#saveLidlSpend(ticket.id, date, totalCents, detail.lines);
      const result = photo ? { counted: [] as string[], unmatched: [] as string[] }
        : this.#addBought(detail.lines.map(l => ({ name: l.name, quantity: l.weight ? 1 : l.quantity, amount: null })));
      applied.add(ticket.id);
      this.store.set('lidlAppliedReceipts', [...applied].slice(-200));
      done.unshift({ id: ticket.id, date, total: totalCents === null ? null : totalCents / 100, ...result });
      this.store.update<AhReceiptLog[]>('lidlReceiptLog', [], log => [done[0], ...log].slice(0, 10));
    }
    this.store.set('lidlLastSync', this.now());
    if (!done.length) return { receipts: done };
    if (done.some(r => r.unmatched.length)) await this.matchReceiptLines().catch(error => console.error('Bonregels koppelen:', (error as Error).message));
    this.changed();
    const log = this.store.get<AhReceiptLog[]>('lidlReceiptLog', []);
    return { receipts: done.map(d => log.find(l => l.id === d.id) ?? d) };
  }

  /** Een foto van dezelfde Lidl-bon (dag en bedrag), ingevoerd vóór de koppeling. */
  #lidlPhoto(date: string, totalCents: number) {
    return this.store.spends(date, date).find(s => s.source === 'manual' && /lidl/i.test(s.shop ?? '') && Math.abs(s.totalCents - totalCents) <= 1) ?? null;
  }

  /** Een nieuwe Lidl-bon in het uitgavenboek: dezelfde bon als foto telt dan niet meer mee. */
  #excludeLidlPhoto(date: string, totalCents: number) {
    const photo = this.#lidlPhoto(date, totalCents);
    if (photo && !photo.excluded) this.store.saveSpend({ ...photo, excluded: true, note: [photo.note, 'staat ook in Lidl Plus'].filter(Boolean).join('; ') });
  }

  /** Een Lidl-bon in het uitgavenboek; de kortingen horen bij het artikel erboven. */
  #saveLidlSpend(ticketId: string, date: string, totalCents: number | null, lines: LidlLine[]) {
    const id = 'lidl:' + ticketId;
    const prev = this.store.spend(id);
    const mapped: SpendLine[] = [];
    const discounts: SpendDiscount[] = [];
    for (const l of lines) {
      const kg = l.weight ? l.quantity : 0;
      const index = mapped.push({ name: l.name, quantity: l.weight ? 1 : l.quantity, cents: l.cents, ...(kg ? { pack: `${String(Math.round(kg * 1000) / 1000).replace('.', ',')} kg` } : {}) }) - 1;
      for (const d of l.discounts) discounts.push({ name: d.name, cents: d.cents, line: index });
    }
    const total = totalCents ?? prev?.totalCents ?? mapped.reduce((sum, l) => sum + l.cents, 0) + discounts.reduce((sum, d) => sum + d.cents, 0);
    if (!prev) this.#excludeLidlPhoto(date, total);
    this.store.saveSpend({ ...prev, id, source: 'lidl', date, totalCents: total, lines: mapped, sized: true, discounts });
  }

  /**
   * Wat Weekmand nog wil kopen en niet al in de Picnic-mand zit, als tekst voor Mijn lijst in de
   * AH-app: de naam van het ingrediënt met de verpakking die Weekmand zou kopen ('Halfvolle melk (1 liter)').
   */
  async ahListProposal() {
    const plan = await this.currentPlan();
    return plan.lines.filter(l => l.add > 0 && !l.declined).map(l => {
      const def = l.key ? this.catalog.ingredient(l.key) : undefined;
      const name = def?.name ?? l.product;
      return { id: l.productId, text: l.unitQuantity ? `${name} (${l.unitQuantity})` : name, quantity: l.add, match: def ? normalize(def.name) : baseName(l.product) };
    });
  }

  /**
   * Zet boodschappen op Mijn lijst in de AH-app. Zonder keuze: alles wat Weekmand nog wil kopen.
   * Wat al (niet afgestreept) op de lijst staat, wordt overgeslagen.
   */
  async sendToAhList(input: { ids?: string[]; extra?: string[] } = {}) {
    check(this.ah.linked, 'Koppel eerst je AH-account (Meer → Albert Heijn).', 409);
    const proposal = Array.isArray(input.ids) && !input.ids.length ? [] : await this.ahListProposal();
    const chosen = Array.isArray(input.ids) && input.ids.length ? proposal.filter(p => input.ids!.includes(p.id)) : proposal;
    const extra = (Array.isArray(input.extra) ? input.extra : []).map(s => String(s).trim()).filter(s => s && s.length <= 80).slice(0, 30);
    const wanted = [...chosen, ...extra.map(text => ({ text, quantity: 1, match: normalize(text) }))];
    check(wanted.length, 'Er is niets om op de lijst te zetten.');
    const onList = (await this.ah.list()).filter(i => !i.struck).map(i => normalize(i.description));
    const added: typeof wanted = [];
    const skipped: string[] = [];
    for (const w of wanted) {
      if (!w.match || onList.some(d => d.includes(w.match)) || added.some(a => a.match === w.match)) skipped.push(w.text);
      else added.push(w);
    }
    await this.ah.addToList(added.map(a => ({ description: a.text, quantity: a.quantity })));
    return { added: added.map(a => a.text), skipped };
  }

  /** Nieuwe AH-kassabonnen ophalen en de producten bij de voorraad tellen (elke bon één keer). */
  importAhReceipts() {
    // Eén ophaalronde tegelijk (planner en knop), anders kan een bon dubbel tellen.
    this.#ahImport ??= this.#importAhReceipts().finally(() => { this.#ahImport = null; });
    return this.#ahImport;
  }

  async #importAhReceipts() {
    check(this.ah.linked, 'Koppel eerst je AH-account (Meer → Albert Heijn).', 409);
    const since = this.store.get<string | null>('ahSince', null) ?? addDays(localDate(this.now()), -3);
    const applied = new Set(this.store.get<string[]>('ahAppliedReceipts', []));
    const fresh = (await this.ah.receipts(10)).filter(r => !applied.has(r.id) && r.dateTime.slice(0, 10) >= since).reverse().slice(0, 5);
    const done: AhReceiptLog[] = [];
    for (const receipt of fresh) {
      if (done.length && this.searchPause) await new Promise(r => setTimeout(r, this.searchPause));
      const { lines, discounts } = await this.ah.receiptDetails(receipt.id);
      this.#saveAhSpend(receipt.id, receipt.dateTime.slice(0, 10), receipt.total === null ? null : Math.round(receipt.total * 100), lines, discounts);
      const result = this.#addBought(lines);
      applied.add(receipt.id);
      this.store.set('ahAppliedReceipts', [...applied].slice(-200));
      done.unshift({ id: receipt.id, date: receipt.dateTime, total: receipt.total, ...result });
      this.store.update<AhReceiptLog[]>('ahReceiptLog', [], log => [done[0], ...log].slice(0, 10));
    }
    this.store.set('ahLastSync', this.now());
    if (!done.length) return { receipts: done };
    // Onbekende regels: de AI zoekt ze op (als die gekoppeld is). Een fout daarin stopt het ophalen niet.
    if (done.some(r => r.unmatched.length)) await this.matchReceiptLines().catch(error => console.error('Bonregels koppelen:', (error as Error).message));
    this.changed();
    const log = this.store.get<AhReceiptLog[]>('ahReceiptLog', []);
    return { receipts: done.map(d => log.find(l => l.id === d.id) ?? d) };
  }

  /** Producten van een kassabon bij de voorraad tellen. Zonder maat op de bon: één gewone verpakking per stuk. */
  #addBought(lines: AhReceiptLine[]) {
    const counted: string[] = [];
    const unmatched: string[] = [];
    this.store.tx(() => {
      for (const line of lines) {
        if (!(line.quantity > 0) || notGroceries.test(line.name)) continue;
        const quantity = Number.isInteger(line.quantity) && line.quantity <= 50 ? line.quantity : 1;
        const result = this.#countReceiptLine(line.name, quantity);
        if (result === 'ignored') continue;
        if (result) counted.push(result); else unmatched.push(`${quantity}× ${line.name}`);
      }
    });
    return { counted, unmatched };
  }

  /** Telt één bonregel bij de voorraad. Geeft de tekst voor het logboek, 'ignored' of null (onbekend). */
  #countReceiptLine(name: string, quantity: number): string | 'ignored' | null {
    const alias = this.store.get<Record<string, ReceiptAlias>>('receiptAliases', {})[receiptKey(name)];
    if (alias && alias.key === null) return 'ignored';
    const def = alias?.key ? this.catalog.ingredient(alias.key) : this.catalog.resolve(receiptName(name));
    const pack = def ? packAmount(name, def) ?? alias?.amount ?? def.packs[0]?.amount : undefined;
    if (!def || !pack) return null;
    const item = this.store.pantryItem(def.key) ?? { key: def.key, amount: null, checkedAt: null, minimum: 0 };
    this.store.savePantry({ ...item, amount: (item.amount ?? 0) + pack * quantity, checkedAt: new Date(this.now()).toISOString() });
    return `${quantity}× ${name} → ${def.name}`;
  }

  /** Onbekende bonregels uit de recente bonnen (AH, Lidl of allebei), één keer per naam. */
  unmatchedReceiptLines(source?: 'ah' | 'lidl') {
    const seen = new Map<string, { name: string; quantity: number }>();
    const logs = source ? [source + 'ReceiptLog'] : ['ahReceiptLog', 'lidlReceiptLog'];
    for (const entry of logs.flatMap(key => this.store.get<AhReceiptLog[]>(key, []))) {
      for (const text of entry.unmatched) {
        const m = /^(\d+)× (.+)$/.exec(text);
        const name = m ? m[2] : text;
        const known = seen.get(receiptKey(name));
        seen.set(receiptKey(name), { name, quantity: (known?.quantity ?? 0) + (m ? Number(m[1]) : 1) });
      }
    }
    return [...seen.values()];
  }

  /**
   * Laat de AI onbekende bonregels koppelen aan een ingrediënt (of als 'geen boodschap' markeren).
   * Elke uitkomst wordt onthouden, dus een volgende bon met dezelfde regel kost geen AI meer.
   * Zonder `force` vraagt Weekmand een regel maar één keer.
   */
  async matchReceiptLines({ force = false } = {}) {
    const asked = new Set(this.store.get<string[]>('receiptAsked', []));
    const open = this.unmatchedReceiptLines().filter(l => force || !asked.has(receiptKey(l.name))).slice(0, 40);
    if (!open.length) return { matched: [] as string[], unknown: [] as string[] };
    const ingredients = this.catalog.ingredients().map(i => ({ key: i.key, name: i.name, unit: i.unit }));
    const answers = this.receiptMatcher ? await this.receiptMatcher(open.map(l => l.name), ingredients) : null;
    if (!answers) {
      check(!force, 'Koppel eerst een AI-aanbieder (Meer → AI-aanbieder), of koppel de regels zelf.', 409);
      return { matched: [] as string[], unknown: open.map(l => l.name) };
    }
    const aliases = this.store.get<Record<string, ReceiptAlias>>('receiptAliases', {});
    const matched: string[] = [];
    for (const a of answers) {
      const line = open.find(l => receiptKey(l.name) === receiptKey(String(a.receipt ?? '')));
      if (!line) continue;
      const amount = typeof a.amount === 'number' && a.amount > 0 && a.amount <= 20_000 ? a.amount : undefined;
      if (a.kind === 'ignore') aliases[receiptKey(line.name)] = { key: null, by: 'ai' };
      else if (a.kind === 'existing' && a.key && this.catalog.ingredient(a.key)) aliases[receiptKey(line.name)] = { key: a.key, amount, by: 'ai' };
      else if (a.kind === 'new' && typeof a.name === 'string' && /^[\p{L}\d' -]{2,40}$/u.test(a.name.trim()) && ['g', 'ml', 'st'].includes(String(a.unit))) {
        const def = this.catalog.ensureIngredient(a.name.trim(), a.unit as BaseUnit, categories.includes(a.category as Category) ? a.category as Category : undefined);
        aliases[receiptKey(line.name)] = { key: def.key, amount, by: 'ai' };
      } else continue;
      matched.push(line.name);
    }
    this.store.set('receiptAliases', aliases);
    this.store.set('receiptAsked', [...new Set([...asked, ...open.map(l => receiptKey(l.name))])].slice(-500));
    this.#recountReceiptLog();
    return { matched, unknown: open.map(l => l.name).filter(n => !matched.includes(n)) };
  }

  /** Zelf een bonregel koppelen aan een ingrediënt (naam of sleutel), of met null negeren. */
  mapReceiptLine(name: string, ingredient: string | null, create?: NewIngredient) {
    check(typeof name === 'string' && name.trim() && name.length <= 80, 'Welke bonregel?');
    let alias: ReceiptAlias = { key: null, by: 'user' };
    if (ingredient !== null) alias = { key: this.#ingredientFor(ingredient, create).key, by: 'user' };
    this.store.update<Record<string, ReceiptAlias>>('receiptAliases', {}, a => ({ ...a, [receiptKey(name)]: alias }));
    this.#recountReceiptLog();
    this.changed();
    return { name: name.trim(), key: alias.key };
  }

  /** Onbekende regels in het logboek die inmiddels gekoppeld zijn alsnog bij de voorraad tellen. */
  #recountReceiptLog() {
    for (const key of ['ahReceiptLog', 'lidlReceiptLog']) this.#recount(key);
  }

  #recount(key: string) {
    const log = this.store.get<AhReceiptLog[]>(key, []);
    if (!log.length) return;
    this.store.tx(() => {
      for (const entry of log) {
        const still: string[] = [];
        for (const text of entry.unmatched) {
          const m = /^(\d+)× (.+)$/.exec(text);
          const result = m ? this.#countReceiptLine(m[2], Number(m[1])) : null;
          if (result === 'ignored') (entry.ignored ??= []).push(m![2]);
          else if (result) entry.counted.push(result);
          else still.push(text);
        }
        entry.unmatched = still;
      }
      this.store.set(key, log);
    });
  }

  // ───────────── Budget: wat er werkelijk uitgegeven is ─────────────

  /** Maandbudget (standaard afgeleid van het mandbudget per bestelling) en limieten per categorie. */
  budgetSettings() {
    const s = this.store.get<BudgetPrefs>('budget', {});
    const derived = Math.round(this.household.budget * 52 / 12 / 5) * 500;
    return { monthCents: s.monthCents ?? derived, custom: !!s.monthCents, limits: s.limits ?? {} };
  }

  setBudget(input: { month?: unknown; limit?: { category?: unknown; month?: unknown } }) {
    const empty = (v: unknown) => v === null || v === '' || v === 0 || v === '0';
    this.store.update<BudgetPrefs>('budget', {}, s => {
      const next: BudgetPrefs = { ...s, limits: { ...s.limits } };
      if (input.month !== undefined) {
        if (empty(input.month)) delete next.monthCents;
        else {
          const m = Number(String(input.month).replace(',', '.'));
          check(Number.isFinite(m) && m >= 10 && m <= 20000, 'Kies een maandbudget tussen € 10 en € 20.000.');
          next.monthCents = Math.round(m * 100);
        }
      }
      if (input.limit) {
        const category = String(input.limit.category) as BudgetCategory;
        check(categoryKeys.includes(category), 'Onbekende categorie.');
        if (empty(input.limit.month)) delete next.limits![category];
        else {
          const v = Number(String(input.limit.month).replace(',', '.'));
          check(Number.isFinite(v) && v > 0 && v <= 20000, 'Kies een limiet tussen € 0 en € 20.000 per maand.');
          next.limits![category] = Math.round(v * 100);
        }
      }
      return next;
    });
    return this.budgetSettings();
  }

  /** Hoe een product meetelt: eigen keuze, dan de AI, dan de meegeleverde indeling, dan vaste regels, dan de catalogus. */
  #labeler() {
    const saved = this.store.get<Record<string, ProductLabel>>('productLabels', {});
    const aliases = this.store.get<Record<string, ReceiptAlias>>('receiptAliases', {});
    const memo = new Map<string, ProductLabel | null>();
    return (name: string): ProductLabel | null => {
      const key = labelKey(name);
      if (memo.has(key)) return memo.get(key)!;
      const shared = this.shared.labels[key];
      let label: ProductLabel | null = saved[key] ?? (shared && categoryKeys.includes(shared.category) && kindKeys.includes(shared.kind) ? { ...shared, by: 'gedeeld' } : null);
      const rule = label ? null : ruleCategory(name);
      if (rule) label = { category: rule, kind: kindOf(rule), by: 'regel' };
      if (!label) {
        const alias = aliases[receiptKey(name)];
        if (alias && !alias.key) label = { category: 'huishouden', kind: 'geen-eten', by: 'catalogus' };
        else {
          const def = alias?.key ? this.catalog.ingredient(alias.key) : this.catalog.resolve(name) ?? this.catalog.resolve(receiptName(name));
          if (def) { const category = categoryFromCatalog(def.category); label = { category, kind: kindOf(category), by: 'catalogus' }; }
        }
      }
      memo.set(key, label);
      return label;
    };
  }

  /**
   * Totalen en regels van Picnic-bezorgingen en AH-kassabonnen bijhouden. De totalen komen in één
   * keer (een paar verzoeken); de regels per aankoop rustig aan, `details` per keer, nieuwste eerst.
   */
  syncSpending(options: { details?: number } = {}) {
    this.#spendSync ??= this.#syncSpending(Math.max(1, Math.min(20, options.details ?? 4))).finally(() => { this.#spendSync = null; });
    return this.#spendSync;
  }

  async #syncSpending(details: number) {
    const result = { added: 0, detailed: 0, errors: [] as string[] };
    const today = localDate(this.now());
    const cutoff = addDays(today, -3 * 366);
    let calls = 0;
    const pause = async () => { if (calls++ && this.searchPause) await new Promise(r => setTimeout(r, this.searchPause)); };
    // AH-bonnen van vóór de bonusregels komen ook nog een keer langs.
    const yearAgo = addDays(today, -366);
    // Eerst wat nog geen regels heeft; daarna een paar aankopen van het afgelopen jaar zonder
    // verpakkingen (van vóór 09-11-2026), zodat 'Duurder geworden' per verpakking kan vergelijken.
    const missing = (source: SpendSource, n: number) => {
      const all = [...this.store.spendIndex(source)].sort((a, b) => b[1].date.localeCompare(a[1].date));
      const open = (v: { detailed: boolean; discounts: boolean }) => !v.detailed || (source === 'ah' && !v.discounts);
      return [
        ...all.filter(([, v]) => open(v)).slice(0, n),
        // AH: een bon ophalen is één licht verzoek; Picnic rustiger.
        ...all.filter(([, v]) => !open(v) && !v.sized && v.date >= yearAgo).slice(0, source === 'ah' ? Math.max(SIZE_BACKFILL, n) : SIZE_BACKFILL),
      ];
    };
    if (this.picnic.ready()) {
      try {
        await pause();
        const index = this.store.spendIndex('picnic');
        for (const s of await this.picnic.deliverySummaries()) {
          if (s.status !== 'COMPLETED' || !s.id) continue;
          const when = Date.parse(s.windowStart ?? s.creationTime);
          if (!Number.isFinite(when) || when > this.now()) continue;
          const date = localDate(when);
          if (date < cutoff || index.has('picnic:' + s.id)) continue;
          this.store.saveSpend({ id: 'picnic:' + s.id, source: 'picnic', date, totalCents: s.totalPrice });
          result.added++;
        }
        for (const [id, v] of missing('picnic', details)) {
          await pause();
          this.#savePicnicSpend(id, v.date, await this.picnic.delivery(id.slice('picnic:'.length)));
          result.detailed++;
        }
      } catch (error) { result.errors.push('Picnic: ' + (error as Error).message); }
    }
    if (this.ah.linked) {
      try {
        const index = this.store.spendIndex('ah');
        const state = this.store.get<{ ahOffset?: number; ahDone?: boolean }>('spendBackfill', {});
        // Elke keer de nieuwste bonnen, en zolang het terugzoeken niet klaar is één oudere pagina.
        for (const offset of [0, ...(state.ahDone ? [] : [state.ahOffset ?? 25])]) {
          await pause();
          const page = await this.ah.receipts(25, offset);
          let fresh = 0;
          for (const r of page) {
            const date = r.dateTime.slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < cutoff || r.total === null || index.has('ah:' + r.id)) continue;
            this.store.saveSpend({ id: 'ah:' + r.id, source: 'ah', date, totalCents: Math.round(r.total * 100) });
            index.set('ah:' + r.id, { date, detailed: false });
            result.added++;
            fresh++;
          }
          // Klaar bij een korte pagina, bonnen van vóór de grens, of een pagina zonder nieuwe bonnen (dan bladert AH niet verder).
          if (offset) this.store.set('spendBackfill', { ahOffset: offset + 25, ahDone: page.length < 25 || !fresh || page.some(r => r.dateTime.slice(0, 10) < cutoff) });
        }
        for (const [id, v] of missing('ah', Math.max(1, Math.ceil(details * 3 / 4)))) {
          await pause();
          const { lines, discounts } = await this.ah.receiptDetails(id.slice(3));
          this.#saveAhSpend(id.slice(3), v.date, null, lines, discounts);
          result.detailed++;
        }
        await this.#lookupAhSizes(yearAgo, pause);
      } catch (error) { result.errors.push('AH: ' + (error as Error).message); }
    }
    if (this.lidl.linked) {
      try {
        const index = this.store.spendIndex('lidl');
        const state = this.store.get<{ page?: number; done?: boolean }>('lidlBackfill', {});
        // Elke keer de nieuwste pagina, en zolang het terugzoeken niet klaar is één oudere.
        for (const page of [1, ...(state.done ? [] : [state.page ?? 2])]) {
          await pause();
          const { tickets, more } = await this.lidl.tickets(page);
          let fresh = 0;
          for (const t of tickets) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date) || t.date < cutoff || t.totalCents === null || index.has('lidl:' + t.id)) continue;
            this.#excludeLidlPhoto(t.date, t.totalCents);
            this.store.saveSpend({ id: 'lidl:' + t.id, source: 'lidl', date: t.date, totalCents: t.totalCents });
            index.set('lidl:' + t.id, { date: t.date, detailed: false, discounts: false, sized: false });
            result.added++;
            fresh++;
          }
          if (page > 1) this.store.set('lidlBackfill', { page: page + 1, done: !more || !fresh || tickets.some(t => t.date < cutoff) });
        }
        for (const [id, v] of missing('lidl', Math.max(1, Math.ceil(details * 3 / 4)))) {
          await pause();
          const d = await this.lidl.ticket(id.slice('lidl:'.length));
          this.#saveLidlSpend(id.slice('lidl:'.length), v.date, d.totalCents, d.lines);
          result.detailed++;
        }
      } catch (error) { result.errors.push('Lidl: ' + (error as Error).message); }
    }
    this.store.set('spendSync', { at: this.now(), errors: result.errors });
    return result;
  }

  #savePicnicSpend(id: string, date: string, d: { orders: { status: string; checkoutTotalPrice: number; promotionSavings: number; membershipSavings: number; items: { name: string; quantity: number; displayPrice: number; unitQuantity?: string }[] }[] }) {
    const orders = d.orders.filter(o => o.status !== 'CANCELLED');
    const prev = this.store.spend(id);
    const savings = orders.reduce((sum, o) => sum + (o.promotionSavings || 0) + (o.membershipSavings || 0), 0);
    this.store.saveSpend({
      ...prev, id, source: 'picnic', date,
      totalCents: orders.reduce((sum, o) => sum + (o.checkoutTotalPrice || 0), 0) || prev?.totalCents || 0,
      lines: orders.flatMap(o => o.items.map(i => ({ name: i.name, quantity: i.quantity, cents: Math.round(i.displayPrice || 0), ...(i.unitQuantity ? { pack: String(i.unitQuantity).slice(0, 60) } : {}) }))),
      sized: true, ...(savings > 0 ? { savingsCents: savings } : {}),
    });
  }

  /**
   * Verpakkingsmaat van AH-producten op de bonnen van het afgelopen jaar: elk product één keer,
   * hooguit 25 per keer. Een product dat AH niet kent, wordt na een maand nog eens geprobeerd.
   */
  async #lookupAhSizes(since: string, pause: () => Promise<void>) {
    const known = this.store.get<Record<string, { pack: string | null; at: number }>>('ahSizes', {});
    const wanted = new Set<string>();
    for (const s of this.store.spends(since, '9999-12-31')) {
      if (s.source !== 'ah') continue;
      for (const l of s.lines ?? []) {
        const k = l.productId && known[l.productId];
        if (l.productId && !this.shared.ahSizes[l.productId] && (!k || (k.pack === null && this.now() - k.at > 30 * day))) wanted.add(l.productId);
      }
    }
    if (!wanted.size) return;
    await pause();
    const sizes = await this.ah.productSizes([...wanted].slice(0, 25));
    this.store.update<Record<string, { pack: string | null; at: number }>>('ahSizes', {}, all => {
      for (const [id, pack] of sizes) all[id] = { pack, at: this.now() };
      return all;
    });
  }

  /** De verpakking van een bonregel: van Picnic meegegeven, of voor AH opgezocht via het product-id. */
  #packOf() {
    const ah = this.store.get<Record<string, { pack: string | null }>>('ahSizes', {});
    return (l: SpendLine) => l.pack ?? (l.productId ? ah[l.productId]?.pack ?? this.shared.ahSizes[l.productId] : null);
  }

  /** Een AH-bon in het uitgavenboek; de bonusregels worden op naam aan de producten gekoppeld. */
  #saveAhSpend(receiptId: string, date: string, totalCents: number | null, lines: AhReceiptLine[], discounts: AhDiscount[] | null) {
    const id = 'ah:' + receiptId;
    const prev = this.store.spend(id);
    const mapped = lines.map(l => ({ name: l.name, quantity: l.quantity || 1, cents: Math.round((l.amount ?? 0) * 100), ...(l.productId ? { productId: l.productId } : {}) }));
    const found = discounts ? matchDiscounts(mapped, discounts.map(d => ({ name: d.name, cents: Math.round(d.amount * 100) })).filter(d => d.cents)) : prev?.discounts;
    this.store.saveSpend({ ...prev, id, source: 'ah', date, totalCents: totalCents ?? prev?.totalCents ?? mapped.reduce((sum, l) => sum + l.cents, 0), lines: mapped, sized: true, ...(found ? { discounts: found } : {}) });
  }

  /** Het overzicht voor de Budget-tab: één periode, met de trend ervoor. */
  budgetOverview(input: { period?: unknown; offset?: unknown } = {}) {
    const period: Period = input.period === 'week' || input.period === 'year' ? input.period : 'month';
    const offset = Math.max(-600, Math.min(0, Math.round(Number(input.offset) || 0)));
    const today = localDate(this.now());
    const range = periodRange(period, today, offset);
    const spends = this.store.spends(range.start, range.end);
    const counted = spends.filter(s => !s.excluded);
    const label = this.#labeler();
    const summary = summarize(counted, label);
    const settings = this.budgetSettings();
    const budget = budgetFor(period, settings.monthCents);
    const current = today >= range.start && today <= range.end;
    const elapsed = current ? Math.round((Date.parse(today) - Date.parse(range.start)) / day) + 1 : range.days;
    const first = this.store.firstSpendDate();
    const n = period === 'year' ? Math.min(8, Math.max(1, Number(range.start.slice(0, 4)) - Number((first ?? range.start).slice(0, 4)) + 1)) : 12;
    const ranges = Array.from({ length: n }, (_, i) => ({ ...periodRange(period, today, offset - (n - 1 - i)), offset: offset - (n - 1 - i) }));
    const previous = periodRange(period, today, offset - 1);
    const totals = this.store.spendTotals(ranges[0].start < previous.start ? ranges[0].start : previous.start, range.end);
    const sum = (r: { start: string; end: string }) => totals.reduce((s, t) => t.date >= r.start && t.date <= r.end ? s + t.cents : s, 0);
    const persons = Math.max(1, this.household.adults + this.household.children + this.household.toddlers);
    const index = [...this.store.spendIndex('picnic').values(), ...this.store.spendIndex('ah').values()];
    const sync = this.store.get<{ at: number; errors: string[] } | null>('spendSync', null);
    return {
      period, offset, range, current, elapsed, today,
      budget, monthBudget: settings.monthCents, customBudget: settings.custom,
      ...summary,
      previousCents: sum(previous), previousLabel: previous.label,
      forecastCents: current && elapsed < range.days && summary.totalCents ? Math.round(summary.totalCents / elapsed * range.days) : null,
      perPersonDayCents: Math.round(summary.totalCents / persons / elapsed),
      persons,
      trend: ranges.map(r => ({ label: r.short, title: r.label, offset: r.offset, cents: sum(r), budget: budgetFor(period, settings.monthCents) })),
      limits: Object.fromEntries(Object.entries(settings.limits).map(([k, v]) => [k, budgetFor(period, v ?? 0)])),
      monthLimits: settings.limits,
      products: summary.products.slice(0, 200),
      unlabeled: summary.products.filter(p => !p.by).length,
      priceChanges: priceChanges(this.store.spends(addDays(range.end, -365), range.end).filter(s => !s.excluded), this.#packOf()).slice(0, 10),
      purchases: [...spends].reverse().map(s => ({
        id: s.id, source: s.source, date: s.date, totalCents: s.totalCents, detailed: !!s.lines, lines: s.lines?.length ?? 0,
        shop: shopName(s), note: s.note ?? null, category: s.category ?? null, excluded: !!s.excluded,
      })),
      categoryList: budgetCategories.map(c => ({ key: c.key, label: c.label, kind: c.kind })),
      sync: { at: sync?.at ?? null, errors: sync?.errors ?? [], pending: index.filter(v => !v.detailed).length, total: index.length, sources: { picnic: this.picnic.ready(), ah: this.ah.linked } },
    };
  }

  /** De regels van één aankoop, met hoe elk product meetelt. */
  spendDetail(id: string) {
    const spend = this.store.spend(String(id));
    check(spend, 'Onbekende aankoop.', 404);
    const label = this.#labeler();
    const bonus = bonusPerLine(spend);
    return {
      ...spend,
      lines: spend.lines?.map((l, i) => {
        const adjustment = adjustmentLine.test(l.name) || l.cents < 0;
        const found = adjustment ? null : label(l.name);
        return {
          ...l, adjustment, category: found?.category ?? null, kind: found?.kind ?? null, by: found?.by ?? null,
          bonusCents: bonus.perLine.get(i) ?? 0, bonusNames: (spend.discounts ?? []).filter(d => d.line === i).map(d => d.name),
        };
      }) ?? null,
      /** Bonusregels die Weekmand niet aan een product kon koppelen. */
      looseDiscounts: (spend.discounts ?? []).filter(d => d.line === null || !spend.lines?.[d.line]),
    };
  }

  /** Productnamen die nog niet ingedeeld zijn (geen eigen keuze, AI, regel of catalogus). */
  unlabeledProducts(includeAsked = false) {
    const label = this.#labeler();
    // Pas na drie pogingen zonder antwoord laat Weekmand een product rusten (tot je zelf op "AI indelen" tikt).
    const tries = this.store.get<Record<string, number>>('productLabelTries', {});
    const asked = new Set(includeAsked ? [] : Object.keys(tries).filter(k => tries[k] >= 3));
    const names = new Map<string, string>();
    const today = localDate(this.now());
    for (const s of this.store.spends(addDays(today, -3 * 366), today)) {
      for (const l of s.lines ?? []) {
        const key = labelKey(l.name);
        if (l.cents <= 0 || adjustmentLine.test(l.name) || names.has(key) || asked.has(key) || label(l.name)) continue;
        names.set(key, l.name);
      }
    }
    return [...names.values()];
  }

  /** Laat de AI producten indelen (categorie, en of het nodig of extra is). Zonder AI: niets (force: 409). */
  async labelProducts(options: { force?: boolean } = {}) {
    const names = this.unlabeledProducts(options.force);
    if (!names.length) return { labeled: 0, remaining: 0 };
    if (!this.productClassifier) {
      check(!options.force, 'Koppel eerst een AI (Meer → AI-aanbieder) om producten te laten indelen.', 409);
      return { labeled: 0, remaining: names.length };
    }
    // Kleine porties: een lange lijst past niet in één antwoord en komt dan maar half terug.
    let labeled = 0, asked = 0;
    for (let i = 0; i < Math.min(names.length, 100); i += 25) {
      const batch = names.slice(i, i + 25);
      const answers = await this.productClassifier(batch);
      if (!answers) break;
      labeled += this.#saveProductLabels(batch, answers);
      asked += batch.length;
    }
    return { labeled, remaining: names.length - asked };
  }

  #saveProductLabels(batch: string[], answers: { name: string; category: BudgetCategory; kind: SpendKind }[]) {
    const wanted = new Set(batch.map(labelKey));
    const answered = new Set<string>();
    let labeled = 0;
    this.store.update<Record<string, ProductLabel>>('productLabels', {}, saved => {
      for (const a of answers) {
        const key = labelKey(String(a.name ?? ''));
        if (!wanted.has(key) || !categoryKeys.includes(a.category) || !kindKeys.includes(a.kind)) continue;
        answered.add(key);
        if (saved[key]?.by === 'user') continue;
        saved[key] = { category: a.category, kind: a.kind, by: 'ai' };
        labeled++;
      }
      return saved;
    });
    this.store.update<Record<string, number>>('productLabelTries', {}, tries => {
      for (const key of wanted) if (answered.has(key)) delete tries[key]; else tries[key] = (tries[key] ?? 0) + 1;
      return tries;
    });
    return labeled;
  }

  setProductLabel(input: { name?: unknown; category?: unknown; kind?: unknown }) {
    const name = String(input.name ?? '').trim();
    check(name && name.length <= 200, 'Geen product.');
    const category = String(input.category) as BudgetCategory;
    check(categoryKeys.includes(category), 'Onbekende categorie.');
    const kind = (input.kind ? String(input.kind) : kindOf(category)) as SpendKind;
    check(kindKeys.includes(kind), 'Kies nodig, extra of geen-eten.');
    this.store.update<Record<string, ProductLabel>>('productLabels', {}, saved => ({ ...saved, [labelKey(name)]: { category, kind, by: 'user' } }));
    return { name, category, kind };
  }

  /** Een uitgave buiten Picnic en AH (markt, bakker, andere supermarkt). Negatief bedrag = terugbetaling. */
  addExpense(input: { date?: unknown; amount?: unknown; shop?: unknown; category?: unknown; note?: unknown }) {
    const today = localDate(this.now());
    const date = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : today;
    check(date <= today && date >= addDays(today, -5 * 366), 'Kies een datum in de afgelopen vijf jaar.');
    const amount = Number(String(input.amount ?? '').replace(',', '.'));
    check(Number.isFinite(amount) && amount !== 0 && Math.abs(amount) <= 5000, 'Vul een bedrag in (maximaal € 5.000).');
    const category = (input.category ? String(input.category) : 'overig') as BudgetCategory;
    check(categoryKeys.includes(category), 'Onbekende categorie.');
    const shop = String(input.shop ?? '').trim().slice(0, 60) || 'Overig';
    const note = String(input.note ?? '').trim().slice(0, 120);
    const spend: Spend = { id: 'manual:' + randomUUID().slice(0, 8), source: 'manual', date, totalCents: Math.round(amount * 100), shop, category, ...(note ? { note } : {}) };
    this.store.saveSpend(spend);
    return spend;
  }

  /**
   * Foto van een kassabon (data-URL) laten lezen door de AI. Slaat nog niets op: de gebruiker
   * controleert winkel, datum, totaal en regels eerst.
   */
  async previewReceiptPhoto(dataUrl: unknown) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''));
    check(m, 'Kies een foto (jpg, png of webp).');
    check(m[2].length <= 8_000_000, 'De foto is te groot. Maak hem kleiner of dichterbij.');
    check(this.receiptReader, 'Koppel eerst een AI (Meer → AI-aanbieder) om bonnetjes te lezen.', 409);
    const today = localDate(this.now());
    const read = await this.receiptReader({ mediaType: m[1] as ImageInput['mediaType'], data: m[2] }, today);
    check(read, 'Koppel eerst een AI (Meer → AI-aanbieder) om bonnetjes te lezen.', 409);
    check(read.lines.length, 'Op deze foto kon de AI geen kassabon lezen. Probeer een scherpere foto, recht van boven, met de hele bon erop.', 422);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(read.date) && read.date <= today && read.date >= addDays(today, -5 * 366) ? read.date : today;
    const shop = read.shop && read.shop === read.shop.toUpperCase() ? read.shop.toLowerCase().replace(/(^|\s)\S/g, c => c.toUpperCase()) : read.shop || 'Onbekende winkel';
    const sumCents = read.lines.reduce((s, l) => s + l.cents, 0) + read.discounts.reduce((s, d) => s + d.cents, 0);
    const totalCents = read.totalCents > 0 ? read.totalCents : sumCents;
    return { ...read, shop, date, totalCents, sumCents, duplicate: this.#sameSpend(date, totalCents) };
  }

  /** Een aankoop op dezelfde dag met hetzelfde bedrag (bijv. een AH-bon die ook uit de app komt). */
  #sameSpend(date: string, totalCents: number) {
    const s = this.store.spends(date, date).find(x => Math.abs(x.totalCents - totalCents) <= 1);
    return s ? { id: s.id, shop: shopName(s), date: s.date, totalCents: s.totalCents } : null;
  }

  /** De gecontroleerde bon opslaan; met pantry ook de producten bij de voorraad tellen. */
  saveReceiptPhoto(input: { shop?: unknown; date?: unknown; totalCents?: unknown; lines?: unknown; discounts?: unknown; pantry?: unknown; force?: unknown }) {
    const today = localDate(this.now());
    const date = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : '';
    check(date && date <= today && date >= addDays(today, -5 * 366), 'Kies een datum in de afgelopen vijf jaar.');
    const totalCents = Math.round(Number(input.totalCents));
    check(Number.isFinite(totalCents) && totalCents !== 0 && Math.abs(totalCents) <= 500_000, 'Vul het totaal van de bon in.');
    const raw = Array.isArray(input.lines) ? input.lines.slice(0, 200) : [];
    const lines = raw.flatMap((l: any) => l && typeof l.name === 'string' && l.name.trim() && Number.isFinite(Number(l.cents))
      ? [{ name: l.name.trim().slice(0, 80), quantity: Number(l.quantity) > 0 ? Math.min(999, Number(l.quantity)) : 1, cents: Math.round(Number(l.cents)) }] : []);
    check(lines.length, 'Er staan geen producten op deze bon.');
    const discounts = (Array.isArray(input.discounts) ? input.discounts.slice(0, 50) : []).flatMap((d: any) => d && typeof d.name === 'string' && Number(d.cents)
      ? [{ name: d.name.trim().slice(0, 80), cents: -Math.abs(Math.round(Number(d.cents))) }] : []);
    const duplicate = this.#sameSpend(date, totalCents);
    check(!duplicate || input.force === true, `Deze bon lijkt er al te staan (${duplicate?.shop}, ${duplicate?.date}).`, 409);
    const shop = String(input.shop ?? '').trim().slice(0, 60) || 'Onbekende winkel';
    const spend: Spend = { id: 'photo:' + randomUUID().slice(0, 8), source: 'manual', date, totalCents, shop, note: 'foto van de bon', lines, ...(discounts.length ? { discounts: matchDiscounts(lines, discounts) } : {}) };
    this.store.saveSpend(spend);
    // De indeling die de AI bij het lezen gaf, bewaren (een eigen keuze gaat voor).
    this.store.update<Record<string, ProductLabel>>('productLabels', {}, saved => {
      for (const l of raw as any[]) {
        const key = labelKey(String(l?.name ?? ''));
        if (!key || saved[key]?.by === 'user' || !categoryKeys.includes(l?.category) || !kindKeys.includes(l?.kind)) continue;
        saved[key] = { category: l.category, kind: l.kind, by: 'ai' };
      }
      return saved;
    });
    let pantry: { counted: string[]; unmatched: string[] } | null = null;
    if (input.pantry === true) {
      pantry = this.#addBought(lines.filter(l => l.cents > 0).map(l => ({ name: l.name, quantity: l.quantity, amount: l.cents / 100 })));
      this.changed();
    }
    return { spend, pantry };
  }

  removeExpense(id: string) {
    const spend = this.store.spend(String(id));
    check(spend && spend.source === 'manual', 'Alleen zelf ingevoerde uitgaven kun je verwijderen; een bon kun je wel niet laten meetellen.');
    this.store.deleteSpend(spend.id);
  }

  /** Een bon niet meetellen (bijv. een cadeau of iets voor het werk), of weer wel. */
  excludeSpend(id: string, excluded: boolean) {
    const spend = this.store.spend(String(id));
    check(spend, 'Onbekende aankoop.', 404);
    const { excluded: _old, ...rest } = spend;
    this.store.saveSpend(excluded ? { ...rest, excluded: true } : rest);
  }

  budgetCsv(input: { from?: unknown; to?: unknown } = {}) {
    const today = localDate(this.now());
    const valid = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const from = valid(input.from) ? String(input.from) : addDays(today, -3 * 366);
    const to = valid(input.to) ? String(input.to) : today;
    return toCsv(this.store.spends(from, to).filter(s => !s.excluded), this.#labeler());
  }

  /** Seintje bij 80% en 100% van een zelf ingesteld maandbudget, en bij een overschreden limiet. */
  budgetAlerts() {
    const settings = this.budgetSettings();
    const limits = Object.entries(settings.limits).filter(([, v]) => v);
    if (!settings.custom && !limits.length) return;
    const range = periodRange('month', localDate(this.now()));
    const summary = summarize(this.store.spends(range.start, range.end).filter(s => !s.excluded), this.#labeler());
    if (settings.custom) {
      const share = summary.totalCents / settings.monthCents;
      if (share >= 1) this.notify({ key: `budget-${range.start}-100`, text: `Het boodschappenbudget voor ${range.label} is op: ${euro(summary.totalCents)} uitgegeven van ${euro(settings.monthCents)}.` });
      else if (share >= 0.8) this.notify({ key: `budget-${range.start}-80`, text: `${Math.round(share * 100)}% van het boodschappenbudget voor ${range.label} is uitgegeven: ${euro(summary.totalCents)} van ${euro(settings.monthCents)}, nog ${euro(settings.monthCents - summary.totalCents)} over.` });
    }
    for (const [category, limit] of limits) {
      const spent = summary.categories.find(c => c.key === category)?.cents ?? 0;
      const name = budgetCategories.find(c => c.key === category)?.label.toLowerCase() ?? category;
      if (spent > limit!) this.notify({ key: `budget-${range.start}-${category}`, text: `De limiet voor ${name} in ${range.label} is overschreden: ${euro(spent)} van ${euro(limit!)}.` });
    }
  }

  // ───────────── Voorstellen uit gewoontes ─────────────

  suggestions() { return this.store.suggestions('open'); }
  respondSuggestion(id: string, accept: boolean) {
    const s = this.store.suggestion(id);
    check(s && s.status === 'open', 'Dit voorstel is al afgehandeld.');
    this.store.saveSuggestion({ ...s, status: accept ? 'accepted' : 'declined' });
    if (accept) this.store.update<AvoidRule[]>('avoid', [], rules => rules.some(r => ruleId(r) === ruleId(s.rule as AvoidRule)) ? rules : [...rules, s.rule as AvoidRule]);
    this.changed();
    return accept ? 'Begrepen, daar houd ik voortaan rekening mee.' : 'Prima, ik laat het zoals het is.';
  }

  describeRule(rule: AvoidRule) {
    if (rule.kind === 'recipe') return `Niet meer voorstellen: ${this.catalog.recipe(rule.recipeId)?.name ?? rule.recipeId}`;
    if (rule.kind === 'tag-weekday') return `Geen ${rule.tag} op ${weekdays[rule.weekday]}`;
    return `Niet automatisch toevoegen: ${this.catalog.ingredient(rule.key)?.name ?? rule.key}`;
  }

  // ───────────── Receptgeschiedenis en beoordelingen ─────────────

  /** Per recept de laatste beoordeling: 1 = favoriet, -1 = liever niet. */
  #latestRatings(): Map<string, { rating: 1 | -1; reason: string | null; date: string; ups: number; downs: number }> {
    const map = new Map<string, { rating: 1 | -1; reason: string | null; date: string; ups: number; downs: number }>();
    for (const r of this.store.ratings()) {
      const prev = map.get(r.recipeId);
      map.set(r.recipeId, { rating: r.rating, reason: r.reason, date: r.date, ups: (prev?.ups ?? 0) + (r.rating === 1 ? 1 : 0), downs: (prev?.downs ?? 0) + (r.rating === -1 ? 1 : 0) });
    }
    return map;
  }
  #withFavorites(recipes: Recipe[]): Recipe[] {
    const latest = this.#latestRatings();
    return recipes.map(r => latest.get(r.id)?.rating === 1 ? { ...r, tags: [...r.tags, 'favoriet'] } : r);
  }
  /** Favorieten komen vaker terug (niet te snel), afgekeurde gerechten zelden. */
  #ratingBonus(recipe: Recipe, recent: string[]) {
    const r = this.#latestRatings().get(recipe.id);
    if (!r) return 0;
    if (r.rating === -1) return -4;
    return recent.includes(recipe.id) ? 0 : 1.5;
  }

  /** Maaltijden die echt besteld zijn en al voorbij (of vandaag), nieuwste eerst. */
  recipeHistory() {
    const today = localDate(this.now());
    return this.store.orderedMeals(today).map(m => {
      const recipe = this.catalog.recipe(m.recipeId);
      const rating = this.store.rating(m.date);
      return {
        date: m.date, day: dayName(m.date), recipeId: m.recipeId, name: recipe?.name ?? m.recipeId, servings: m.servings,
        rating: rating ? (rating.rating === 1 ? 'up' : 'down') : null, reason: rating?.reason ?? null,
      };
    });
  }

  /** De pool van gelikte recepten om te herhalen, met hoe vaak en wanneer het laatst gegeten. */
  favorites() {
    const history = this.store.orderedMeals(localDate(this.now()), 500);
    return [...this.#latestRatings()].filter(([, r]) => r.rating === 1).flatMap(([id, r]) => {
      const recipe = this.catalog.recipe(id);
      if (!recipe) return [];
      const eaten = history.filter(m => m.recipeId === id);
      return [{ id, name: recipe.name, tags: recipe.tags, minutes: recipe.minutes, likes: r.ups, timesEaten: eaten.length, lastEaten: eaten[0]?.date ?? null }];
    }).sort((a, b) => (a.lastEaten ?? '').localeCompare(b.lastEaten ?? ''));
  }

  disliked() {
    return [...this.#latestRatings()].filter(([, r]) => r.rating === -1)
      .map(([id, r]) => ({ id, name: this.catalog.recipe(id)?.name ?? id, reason: r.reason, date: r.date }));
  }

  /** Duimpje omhoog of omlaag voor een gegeten maaltijd; bij omlaag een reden. */
  rateMeal(date: string, rating: 'up' | 'down', reason?: string) {
    check(rating === 'up' || rating === 'down', 'Kies duimpje omhoog of omlaag.');
    const meal = this.store.meal(date);
    check(meal, 'Op die dag staat geen maaltijd.');
    check(date <= localDate(this.now()), 'Beoordelen kan na het eten.');
    const text = (reason ?? '').trim().slice(0, 200) || null;
    this.store.saveRating({ date, recipeId: meal.recipeId, rating: rating === 'up' ? 1 : -1, reason: rating === 'down' ? text : null, at: new Date(this.now()).toISOString() });
    this.changed();
    const name = this.catalog.recipe(meal.recipeId)?.name ?? meal.recipeId;
    return rating === 'up' ? `${name} staat bij je favorieten en komt vaker terug.` : `Genoteerd${text ? ` (${text})` : ''}; ${name} stel ik voorlopig niet meer voor.`;
  }

  // ───────────── Samenvatting voor Home Assistant en meldingen ─────────────

  async snapshot() {
    const today = localDate(this.now());
    const meal = this.store.meal(today);
    const pantry = await this.pantryStatus();
    const delivery = await this.delivery();
    return {
      today: meal ? this.catalog.recipe(meal.recipeId)?.name ?? '' : '',
      tomorrow: (() => { const m = this.store.meal(addDays(today, 1)); return m ? this.catalog.recipe(m.recipeId)?.name ?? '' : ''; })(),
      low_count: pantry.low.length,
      low: pantry.low.map(l => l.name),
      cutoff: delivery.cutOff,
      hours_left: delivery.hoursLeft,
      open_suggestions: this.suggestions().length,
      shop: this.shop.label,
    };
  }

  // ───────────── Overzetten van versie 1 ─────────────

  #migrateV1() {
    const legacy = this.store.legacyState();
    if (!legacy) return;
    const state = legacy.state as { preferences?: Record<string, unknown>; stock?: Record<string, { amount: number; date: string }> } | undefined;
    const prefs = state?.preferences;
    if (prefs && !this.store.get('household', null)) {
      this.store.set('household', {
        ...defaultHousehold, adults: Number(prefs.people) || 2, children: Number(prefs.children) || 0, toddlers: Number(prefs.toddlers) || 0,
        budget: Number(prefs.budget) || defaultHousehold.budget, vegetarian: !!prefs.vegetarian, days: Number(prefs.days) || defaultHousehold.days,
        exclude: ((prefs.exclude as string[]) ?? []).map(k => this.catalog.resolve(k)?.key).filter(Boolean),
      });
    }
    // Versie 1 telde ei en brood in stuks, melk en olie in ml en de rest in gram.
    const v1Unit = (key: string): BaseUnit => ['ei', 'brood'].includes(key) ? 'st' : ['melk', 'olie'].includes(key) ? 'ml' : 'g';
    for (const [key, s] of Object.entries(state?.stock ?? {})) {
      const def = this.catalog.resolve(key);
      if (!def || this.store.pantryItem(def.key)) continue;
      const amount = convert(s.amount, v1Unit(key), def);
      if (amount !== null) this.store.savePantry({ key: def.key, amount: Math.round(amount * 100) / 100, checkedAt: s.date, minimum: 0 });
    }
    if (legacy.picnicHistory) this.store.set('picnicHistory', legacy.picnicHistory);
    this.store.set('migratedV1', true);
  }
}

export type { BaseUnit, IngredientDef };
export { parseUnitQuantity };

/** Hooguit `limit` taken tegelijk; de uitkomsten in dezelfde volgorde. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Een belofte met een tijdslimiet: daarna null. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([promise, new Promise<null>(resolve => { timer = setTimeout(resolve, ms, null); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}

/** Ingrediëntregels uit de webapp (voor `servings` personen) naar hoeveelheden per persoon. */
function perPerson(rows: unknown, servings: number) {
  const list = (Array.isArray(rows) ? rows : []).flatMap((i: any) => {
    const amount = Number(i?.amount);
    const name = String(i?.name ?? '').trim().slice(0, 60);
    return name && amount > 0 ? [{ name, amount: amount / servings, unit: String(i?.unit ?? 'st') }] : [];
  });
  check(list.length, 'Geef minstens één ingrediënt met een hoeveelheid.');
  return list;
}
