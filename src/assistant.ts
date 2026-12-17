import { converse, defaultPrices, labelOf, listModels, modelOf, onUsage, providers, testConnection, visionModels } from './ai.ts';
import type { AIConfig, ImageInput, Provider, Usage } from './ai.ts';
import type { AdaptedRecipe, LinkReview, MenuIdea, MenuRequest, ProductChoice, ReceiptMatch, RecipeAdapter, Weekmand } from './app.ts';
import { budgetCategories, categoryKeys, kindKeys } from './budget.ts';
import type { BudgetCategory, ReceiptPhoto, SpendKind } from './budget.ts';
import { normalize } from './catalog.ts';
import { check, Problem } from './errors.ts';
import { portions } from './planner.ts';
import { clock, dayName, localDate, longDate } from './time.ts';
import { planSummary, runTool, tools } from './tools.ts';
import type { ToolContext } from './tools.ts';
import { euro } from './units.ts';

const system = `Je bent Weekmand, de boodschappenassistent van een Nederlands huishouden dat boodschappen doet bij Picnic.
Je praat via een chat op de telefoon: antwoord kort, vriendelijk en in het Nederlands, zonder opmaak met sterretjes of tabellen.

Werkwijze:
- Gebruik de tools voor alle feiten over menu, voorraad, mand en producten. Verzin geen producten, prijzen of hoeveelheden.
- Recepten zoeken: gebruik search_web_recipes om echte recepten op Nederlandse receptensites te zoeken op basis van wat de gebruiker vraagt (en find_recipes voor eigen recepten en favorieten). Verzin geen eigen recepten als je een echt recept op internet kunt vinden; stel een paar gevonden opties voor (naam, site, bereidingstijd) of importeer de beste keuze met import_recipe en zet die met set_meal op de gevraagde dag.
- "Vrijdag eten we met 6 man Mexicaans": zoek met search_web_recipes (of find_recipes voor een favoriet), importeer de gekozen link met import_recipe en zet het gerecht met set_meal op vrijdag met servings 6.
- Na een wijziging aan het menu of als de gebruiker iets wil toevoegen of weghalen: roep add_to_cart (of remove_from_cart) aan. Dat berekent alleen het verschil met de mand.
- De gebruiker keurt mandwijzigingen goed met de knop "Naar Picnic sturen" onder jouw antwoord (alleen de verschillen gaan naar Picnic; wat de gebruiker zelf in Picnic zette blijft staan). Noem kort de belangrijkste wijzigingen en het nieuwe totaal, en zeg dat ze op de knop kunnen drukken.
- Zeg alleen dat iets is toegevoegd of weggehaald als add_to_cart, remove_from_cart of link_product dat in deze beurt teruggaf. Noem dan de wijzigingen en het totaal uit die uitkomst (changes, cart_total_after), nooit uit je geheugen of een eerder bericht.
- missing_products betekent: voor dat ingrediënt is nog geen product, dus het komt niet in de mand. Zoek met search_products en koppel met link_product. Kiest de gebruiker een product uit een lijst die jij liet zien, gebruik dan precies het product_id uit search_products, ook bij add_to_cart. Zeg nooit dat een product niet bestaat als search_products het vond.
- Wat jij eerder in dit gesprek zei over producten of de mand kan fout of verouderd zijn. Controleer het met de tools voordat je het herhaalt. Zeg nooit dat een product niet bestaat zonder in deze beurt search_products te hebben gebruikt, met een korte zoekterm zonder maat ("kippenpoten", niet "kippenpoten 650 gram").
- Wil de gebruiker een gerecht op het menu veranderen ("vervang het recept door één met kippenpoten", "zonder paprika"), gebruik dan adapt_meal met die opmerking en daarna add_to_cart. Bedenk het recept niet zelf met set_meal.
- Vraagt de gebruiker om een product "voor" een recept of ingrediënt (bijv. "voeg kippenpoten toe voor het kiprecept"), en staat dat ingrediënt bij de ingrediënten zonder product: zoek het product en koppel het met link_product aan dat ingrediënt, niet met add_to_cart.
- Haal niets van de lijst of uit de mand dat iemand anders in het huishouden heeft toegevoegd (de lijst wordt gedeeld, ook via Telegram), tenzij de gebruiker daar zelf om vraagt.
- Je kunt niet bestellen of betalen; dat doet de gebruiker in de Picnic-app. Zelf iets naar Picnic sturen kun je ook niet; daarvoor is de knop.
- Vraag kort door als iets echt onduidelijk is (welke dag, hoeveel personen).`;

export type ChatResult = { reply: string; reviewId?: string; ai: boolean };
/** Getypte goedkeuring ("naar picnic sturen", "stuur maar", "verstuur"), na normalize(). */
const sendPhrase = /^(ja |ok |oke |prima )?(naar picnic( sturen| versturen)?|(stuur|verstuur)( het| alles| de mand| de wijzigingen)?( maar)?( door| naar picnic)?|doorvoeren|mand (versturen|doorvoeren))$/;

type Entry = { key: string; model?: string; baseUrl?: string };
type Linked = { entries: Partial<Record<Provider, Entry>>; active?: Provider };
/** Verbruik per maand ('2026-11') en per aanbieder|model. */
type UsageLog = Record<string, Record<string, { calls: number; input: number; output: number; cached: number }>>;
const modelId = /^[a-z0-9._:/-]{1,128}$/i;

export class Assistant {
  #app: Weekmand;
  /** Koppelingen zonder "onthouden": alleen tot de volgende herstart. */
  #session: Linked = { entries: {} };

  constructor(app: Weekmand) {
    this.#app = app;
    // Oude vorm (één aanbieder) omzetten; de sleutel blijft dezelfde.
    const old = app.secrets.get('ai');
    if (old && old.provider in providers) {
      app.secrets.set('aiProviders', { ...app.secrets.get('aiProviders'), [old.provider]: { key: old.key, ...(old.model ? { model: old.model } : {}), ...(old.baseUrl ? { baseUrl: old.baseUrl } : {}) } });
      app.secrets.set('aiActive', old.provider);
      app.secrets.set('ai', undefined);
    }
    onUsage(usage => this.#record(usage));
  }

  #saved(): Linked {
    const entries: Partial<Record<Provider, Entry>> = {};
    for (const [p, e] of Object.entries(this.#app.secrets.get('aiProviders') ?? {})) if (p in providers && e) entries[p as Provider] = e;
    const active = this.#app.secrets.get('aiActive');
    return { entries, ...(active && active in entries ? { active: active as Provider } : {}) };
  }

  /** De koppeling van één aanbieder (eerst deze sessie, dan opgeslagen). */
  #entry(provider: Provider): { entry: Entry; source: 'sessie' | 'opgeslagen' } | null {
    const session = this.#session.entries[provider];
    if (session) return { entry: session, source: 'sessie' };
    const saved = this.#saved().entries[provider];
    return saved ? { entry: saved, source: 'opgeslagen' } : null;
  }

  #server(): AIConfig | null {
    const provider = (process.env.AI_PROVIDER || (process.env.OPENAI_API_KEY ? 'openai' : '')) as Provider;
    const key = process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '';
    if (!provider || !(provider in providers) || (!key && provider !== 'local')) return null;
    return { provider, key, model: process.env.AI_MODEL || process.env.OPENAI_MODEL || undefined, baseUrl: process.env.AI_BASE_URL || undefined };
  }

  /** Actieve koppeling: in deze sessie gekozen, opgeslagen, of uit de serverconfiguratie. */
  config(): { config: AIConfig; source: 'sessie' | 'opgeslagen' | 'server' } | null {
    for (const active of [this.#session.active, this.#saved().active]) {
      const found = active ? this.#entry(active) : null;
      if (active && found) return { config: { provider: active, ...found.entry }, source: found.source };
    }
    const server = this.#server();
    return server ? { config: server, source: 'server' } : null;
  }

  status() {
    const active = this.config();
    if (!active) return null;
    const providersLinked = (Object.keys(providers) as Provider[]).flatMap(provider => {
      const found = this.#entry(provider);
      if (!found) return [];
      const config: AIConfig = { provider, ...found.entry };
      // Alleen de laatste vier tekens: genoeg om te zien welke sleutel het is.
      return [{ provider, label: labelOf(config), model: modelOf(config), keyHint: found.entry.key ? '…' + found.entry.key.slice(-4) : '', source: found.source, active: active.source !== 'server' && active.config.provider === provider }];
    });
    return { provider: active.config.provider, label: labelOf(active.config), model: modelOf(active.config), source: active.source, providers: providersLinked };
  }

  /** Koppelen of de sleutel vervangen. Zonder nieuwe sleutel blijft de bewaarde staan. */
  async connect(input: { provider: string; key?: string; model?: string; baseUrl?: string; remember?: boolean }) {
    check(typeof input.provider === 'string' && input.provider in providers, 'Kies een bekende AI-aanbieder.');
    const provider = input.provider as Provider;
    const existing = this.#entry(provider)?.entry;
    const key = (input.key ?? '').trim() || existing?.key || '';
    check(provider === 'local' || /^[!-~]{8,2048}$/.test(key), 'Vul een geldige API-sleutel in.');
    const model = (input.model ?? '').trim() || existing?.model || '';
    check(!model || modelId.test(model), 'Vul een geldig model-ID in of laat het veld leeg.');
    const baseUrl = (input.baseUrl ?? '').trim() || existing?.baseUrl || '';
    if (provider === 'local') check(/^https?:\/\/[^\s]{3,200}$/.test(baseUrl), 'Vul het adres van je lokale model in, bijv. http://192.168.1.20:11434/v1.');
    const entry: Entry = { key, ...(model ? { model } : {}), ...(baseUrl ? { baseUrl } : {}) };
    await testConnection({ provider, ...entry });
    this.#store(provider, entry, input.remember !== false);
    return this.status();
  }

  #store(provider: Provider, entry: Entry, remember: boolean) {
    if (remember) {
      delete this.#session.entries[provider];
      this.#app.secrets.set('aiProviders', { ...this.#app.secrets.get('aiProviders'), [provider]: entry });
      this.#app.secrets.set('aiActive', provider);
      this.#session.active = undefined;
    } else {
      this.#session.entries[provider] = entry;
      this.#session.active = provider;
    }
  }

  /** Wisselen van aanbieder of model, met de bewaarde sleutel. Een ander model wordt eerst kort getest. */
  async use(input: { provider: string; model?: string }) {
    const provider = input.provider as Provider;
    const found = provider in providers ? this.#entry(provider) : null;
    check(found, 'Deze aanbieder is niet gekoppeld.', 404);
    const model = (input.model ?? '').trim();
    check(!model || modelId.test(model), 'Kies een geldig model.');
    const entry: Entry = { ...found.entry };
    if (model && model !== modelOf({ provider, ...found.entry })) {
      entry.model = model;
      await testConnection({ provider, ...entry });
    }
    this.#store(provider, entry, found.source === 'opgeslagen');
    return this.status();
  }

  async models(provider: string) {
    const found = provider in providers ? this.#entry(provider as Provider) : null;
    check(found, 'Deze aanbieder is niet gekoppeld.', 404);
    return { models: await listModels({ provider: provider as Provider, ...found.entry }) };
  }

  /** Eén aanbieder ontkoppelen (zonder aanbieder: allemaal). */
  disconnect(provider?: string) {
    const all = !provider;
    const saved = { ...this.#app.secrets.get('aiProviders') };
    for (const p of Object.keys(providers) as Provider[]) {
      if (!all && p !== provider) continue;
      delete this.#session.entries[p];
      delete saved[p];
      if (this.#session.active === p) this.#session.active = undefined;
    }
    this.#app.secrets.set('aiProviders', Object.keys(saved).length ? saved : undefined);
    const active = this.#app.secrets.get('aiActive');
    if (active && !(active in saved)) this.#app.secrets.set('aiActive', Object.keys(saved)[0]);
  }

  // ───────────── Verbruik en kosten ─────────────

  #record(u: Usage) {
    const month = new Date(this.#app.now()).toISOString().slice(0, 7);
    this.#app.store.update<UsageLog>('aiUsage', {}, log => {
      const row = (log[month] ??= {})[`${u.provider}|${u.model}`] ??= { calls: 0, input: 0, output: 0, cached: 0 };
      row.calls++; row.input += u.input; row.output += u.output; row.cached += u.cached;
      // Hooguit dertien maanden bewaren.
      for (const m of Object.keys(log).sort().slice(0, -13)) delete log[m];
      return log;
    });
  }

  #price(model: string) {
    const own = this.#app.store.get<Record<string, { in: number; out: number }>>('aiPrices', {})[model];
    if (own) return { ...own, own: true };
    const known = defaultPrices.find(p => p.match.test(model));
    return known ? { in: known.in, out: known.out, own: false } : null;
  }

  /** Tokens en geschatte kosten (dollar) per aanbieder en model, per maand, nieuwste eerst. */
  usage() {
    const log = this.#app.store.get<UsageLog>('aiUsage', {});
    const months = Object.keys(log).sort().reverse().map(month => {
      const rows = Object.entries(log[month]).map(([id, r]) => {
        const [provider, ...rest] = id.split('|');
        const model = rest.join('|');
        const price = this.#price(model);
        const cost = price ? ((r.input - r.cached) * price.in + r.cached * price.in / 10 + r.output * price.out) / 1e6 : null;
        return { provider, label: providers[provider as Provider]?.label ?? provider, model, ...r, price, cost };
      }).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.calls - a.calls);
      return { month, rows, cost: rows.reduce((n, r) => n + (r.cost ?? 0), 0), unpriced: rows.some(r => r.cost === null) };
    });
    return { months };
  }

  /** Eigen prijs (dollar per miljoen tokens) voor een model; null zet de schatting terug. */
  setPrice(model: string, price: { in: number; out: number } | null) {
    check(modelId.test(model), 'Onbekend model.');
    if (price) check([price.in, price.out].every(n => Number.isFinite(n) && n >= 0 && n <= 1000), 'Vul prijzen tussen 0 en 1000 dollar per miljoen tokens in.');
    this.#app.store.update<Record<string, { in: number; out: number }>>('aiPrices', {}, prices => {
      if (price) prices[model] = { in: price.in, out: price.out }; else delete prices[model];
      return prices;
    });
    return this.usage();
  }

  /**
   * Afgekorte regels van een AH-kassabon ('TOMAATBLOKJE', 'KL KEUKEN') koppelen aan ingrediënten.
   * Eén aanroep; het model antwoordt via één tool, zodat de uitkomst gestructureerd is.
   * Naar de AI gaan alleen de bonregels en de namen van de ingrediënten.
   */
  async matchReceiptLines(lines: string[], ingredients: { key: string; name: string; unit: string }[]): Promise<ReceiptMatch[] | null> {
    const active = this.config();
    if (!active) return null;
    let answers: ReceiptMatch[] = [];
    const kinds: Record<string, ReceiptMatch['kind']> = { bestaand: 'existing', nieuw: 'new', 'geen-boodschap': 'ignore', onbekend: 'unknown' };
    await converse(active.config, {
      system: `Je koppelt regels van Albert Heijn-kassabonnen aan ingrediënten van een boodschappenapp. Bonregels zijn afgekort en in hoofdletters: "TOMAATBLOKJE" = tomatenblokjes, "TIJGER WIT" = wit tijgerbrood, "AH GEMALEN" = gemalen koffie, "KL KEUKEN" = keukenrol.
Per regel:
- bestaand: het ingrediënt staat in de lijst; geef de sleutel.
- nieuw: eten of drinken dat niet in de lijst staat; geef een korte Nederlandse naam, eenheid en categorie.
- geen-boodschap: geen eten of drinken (keukenrol, vuilniszakken, cadeaus) en niet in de lijst.
- onbekend: je weet echt niet wat het is.
Geef bij per_stuk de inhoud van één stuk in de eenheid van het ingrediënt als je die redelijk weet (blik tomatenblokjes 400 g, pak melk 1000 ml, brood 800 g). Roep koppel_bonregels precies één keer aan met alle regels.`,
      context: 'Ingrediënten (sleutel: naam, eenheid):\n' + ingredients.map(i => `${i.key}: ${i.name} (${i.unit})`).join('\n'),
      history: [],
      message: 'Bonregels:\n' + lines.map(l => '- ' + l).join('\n'),
      tools: [{
        name: 'koppel_bonregels', description: 'Sla de koppeling van alle bonregels op.',
        input: {
          type: 'object', required: ['regels'], additionalProperties: false,
          properties: {
            regels: {
              type: 'array',
              items: {
                type: 'object', required: ['bon', 'soort'], additionalProperties: false,
                properties: {
                  bon: { type: 'string', description: 'De bonregel precies zoals gegeven.' },
                  soort: { type: 'string', enum: Object.keys(kinds) },
                  sleutel: { type: 'string', description: 'Bij bestaand: de sleutel uit de lijst.' },
                  naam: { type: 'string', description: 'Bij nieuw: korte naam, bijv. "Tijgerbrood".' },
                  eenheid: { type: 'string', enum: ['g', 'ml', 'st'] },
                  categorie: { type: 'string', enum: ['groente-fruit', 'aardappel', 'vlees', 'vis', 'vega', 'zuivel-eieren', 'kaas', 'brood', 'pasta-rijst', 'conserven', 'kruiden-sauzen', 'olie-azijn', 'bakken', 'diepvries', 'drinken', 'ontbijt', 'snacks', 'huishouden'] },
                  per_stuk: { type: 'number', description: 'Inhoud van één stuk in de eenheid van het ingrediënt.' },
                },
              },
            },
          },
        },
      }],
      run: async call => {
        if (call.name !== 'koppel_bonregels') return { content: 'Onbekende tool.', isError: true };
        const rows = (call.input as { regels?: unknown })?.regels;
        answers = (Array.isArray(rows) ? rows : []).flatMap((r: any) => r && typeof r.bon === 'string' && kinds[r.soort] ? [{
          receipt: r.bon, kind: kinds[r.soort], key: r.sleutel, name: r.naam, unit: r.eenheid ?? ingredients.find(i => i.key === r.sleutel)?.unit, category: r.categorie, amount: r.per_stuk,
        }] : []);
        return { content: 'Opgeslagen.', isError: false };
      },
      maxSteps: 2,
      effort: 'low',
    });
    return answers;
  }

  /**
   * Producten indelen voor het budget: categorie en of het nodig is of een extraatje.
   * Alleen productnamen gaan naar de AI. null: er is geen AI gekoppeld.
   */
  async classifyProducts(names: string[]): Promise<{ name: string; category: BudgetCategory; kind: SpendKind }[] | null> {
    const active = this.config();
    if (!active) return null;
    let answers: { name: string; category: BudgetCategory; kind: SpendKind }[] = [];
    await converse(active.config, {
      system: `Je deelt boodschappen in voor het huishoudbudget van een Nederlands gezin. De namen komen van Picnic of van Albert Heijn-kassabonnen (afgekort, hoofdletters: "TOMAATBLOKJE" = tomatenblokjes, "KL KEUKEN" = keukenrol).
Per product een categorie en een soort:
- nodig: gewone boodschappen voor maaltijden, ontbijt en lunch, ook koffie, thee, melk, water en fruit.
- extra: wat je niet nodig hebt maar lekker is: snoep, chips, koek, gebak, ijs, frisdrank, energydrank, alcohol, luxe tussendoortjes en traktaties.
- geen-eten: huishouden, schoonmaak, verzorging, baby, huisdier, cadeaus.
Twijfel je tussen nodig en extra, kies dan nodig. Roep deel_in precies één keer aan met alle producten.`,
      context: 'Categorieën: ' + budgetCategories.map(c => `${c.key} (${c.label})`).join(', '),
      history: [],
      message: 'Producten:\n' + names.map(n => '- ' + n).join('\n'),
      tools: [{
        name: 'deel_in', description: 'Sla de indeling van alle producten op.',
        input: {
          type: 'object', required: ['producten'], additionalProperties: false,
          properties: {
            producten: {
              type: 'array',
              items: {
                type: 'object', required: ['naam', 'categorie', 'soort'], additionalProperties: false,
                properties: {
                  naam: { type: 'string', description: 'De productnaam precies zoals gegeven.' },
                  categorie: { type: 'string', enum: categoryKeys },
                  soort: { type: 'string', enum: kindKeys },
                },
              },
            },
          },
        },
      }],
      run: async call => {
        if (call.name !== 'deel_in') return { content: 'Onbekende tool.', isError: true };
        const rows = (call.input as { producten?: unknown })?.producten;
        answers = (Array.isArray(rows) ? rows : []).flatMap((r: any) => r && typeof r.naam === 'string' && categoryKeys.includes(r.categorie) && kindKeys.includes(r.soort)
          ? [{ name: r.naam, category: r.categorie, kind: r.soort }] : []);
        return { content: 'Opgeslagen.', isError: false };
      },
      maxSteps: 2,
      maxTokens: 4000,
      effort: 'low',
    });
    return answers;
  }

  /**
   * Lastige productkeuzes afwegen: welk Picnic-product past bij een ingrediënt, gezien de gerechten
   * waarin het zit. Naar de AI gaan alleen ingrediënt, gerechtnamen en productnamen met maat en prijs.
   * null: geen AI, of de AI gaf geen bruikbaar antwoord.
   */
  async chooseProducts(asks: ProductChoice[]): Promise<{ key: string; productId: string | null; reason: string }[] | null> {
    const active = this.config();
    if (!active || !asks.length) return null;
    let answers: { key: string; productId: string | null; reason: string }[] | null = null;
    await converse(active.config, {
      system: `Je kiest voor een Nederlands huishouden welk Picnic-product bij een ingrediënt van hun recepten hoort. Weeg per ingrediënt af:
- Het product moet passen in de gerechten waarin het ingrediënt zit. Een Hollandse roerbakmix hoort niet in nasi of een Aziatische roerbakschotel; puntpaprika is geen paprika om te vullen; een kant-en-klare maaltijd, saus of kruidenmix is geen losse groente.
- Kies het gewone product dat een Nederlandse thuiskok hiervoor zou kopen, niet per se het goedkoopste. Op de maat hoef je niet te letten; die regelt de app.
- Staat er een afgekeurd product bij, dan paste dat niet; kies iets anders.
- Past geen enkel product echt, kies dan 0: dan kiest het huishouden zelf. Liever niets dan iets verkeerds.
Roep kies_producten precies één keer aan, met een keuze voor elk ingrediënt en een korte reden in het Nederlands.`,
      context: 'Elk ingrediënt staat tussen [vierkante haken] met daaronder de genummerde producten van Picnic.',
      history: [],
      message: asks.map(a => [
        `[${a.key}] ${a.ingredient} (${a.unit}). Gerechten: ${a.recipes.join(', ') || 'onbekend'}.${a.rejected ? ` Afgekeurd: ${a.rejected}.` : ''}`,
        ...a.candidates.map((c, i) => `  ${i + 1}. ${c.name}, ${c.unitQuantity}, ${euro(c.cents)}`),
      ].join('\n')).join('\n\n'),
      tools: [{
        name: 'kies_producten', description: 'Sla de gekozen producten op.',
        input: {
          type: 'object', required: ['keuzes'], additionalProperties: false,
          properties: {
            keuzes: {
              type: 'array',
              items: {
                type: 'object', required: ['sleutel', 'keuze', 'reden'], additionalProperties: false,
                properties: {
                  sleutel: { type: 'string', description: 'De sleutel tussen de vierkante haken.' },
                  keuze: { type: 'integer', minimum: 0, description: 'Het nummer van het product; 0 als geen enkel product past.' },
                  reden: { type: 'string', description: 'Korte reden, hooguit één zin.' },
                },
              },
            },
          },
        },
      }],
      run: async call => {
        if (call.name !== 'kies_producten') return { content: 'Onbekende tool.', isError: true };
        const rows = (call.input as { keuzes?: unknown })?.keuzes;
        answers = (Array.isArray(rows) ? rows : []).flatMap((r: any) => {
          const ask = asks.find(a => a.key === r?.sleutel);
          const n = Number(r?.keuze);
          if (!ask || !Number.isInteger(n) || n < 0 || n > ask.candidates.length) return [];
          return [{ key: ask.key, productId: n === 0 ? null : ask.candidates[n - 1].id, reason: String(r.reden ?? '').slice(0, 200) }];
        });
        return { content: 'Opgeslagen.', isError: false };
      },
      maxSteps: 2,
      maxTokens: 4000,
      effort: 'low',
    });
    return answers;
  }

  /**
   * Automatisch gekozen producten nakijken: past het product bij het ingrediënt en de gerechten?
   * Ruimhartig: alleen duidelijk verkeerde producten afkeuren. null: geen AI of geen antwoord.
   */
  async reviewProductLinks(links: LinkReview[]): Promise<{ key: string; fits: boolean; reason: string }[] | null> {
    const active = this.config();
    if (!active || !links.length) return null;
    let answers: { key: string; fits: boolean; reason: string }[] | null = null;
    await converse(active.config, {
      system: `Je controleert voor een Nederlands huishouden of automatisch gekozen Picnic-producten passen bij de ingrediënten van hun recepten. Per regel: het ingrediënt, de gerechten waarin het zit en het gekozen product.
Keur een product alleen af (past = false) als het duidelijk niet het bedoelde product is, of niet in die gerechten past: een Hollandse roerbakmix voor nasi of een Aziatische roerbakschotel, puntpaprika om te vullen, een kant-en-klare maaltijd, saus of kruidenmix in plaats van het ingrediënt zelf, of iets heel anders.
Een ander merk, een biologische of voordeelvariant of een andere maat is prima. Twijfel je, dan past het.
Roep beoordeel precies één keer aan met alle regels, elk met een korte reden in het Nederlands.`,
      context: 'Elke regel: [sleutel] ingrediënt → gekozen product (gerechten).',
      history: [],
      message: links.map(l => `[${l.key}] ${l.ingredient} → ${l.product} (${l.recipes.join(', ') || 'geen vast gerecht'})`).join('\n'),
      tools: [{
        name: 'beoordeel', description: 'Sla het oordeel over alle gekozen producten op.',
        input: {
          type: 'object', required: ['regels'], additionalProperties: false,
          properties: {
            regels: {
              type: 'array',
              items: {
                type: 'object', required: ['sleutel', 'past', 'reden'], additionalProperties: false,
                properties: {
                  sleutel: { type: 'string', description: 'De sleutel tussen de vierkante haken.' },
                  past: { type: 'boolean' },
                  reden: { type: 'string', description: 'Korte reden, hooguit één zin.' },
                },
              },
            },
          },
        },
      }],
      run: async call => {
        if (call.name !== 'beoordeel') return { content: 'Onbekende tool.', isError: true };
        const rows = (call.input as { regels?: unknown })?.regels;
        answers = (Array.isArray(rows) ? rows : []).flatMap((r: any) => links.some(l => l.key === r?.sleutel) && typeof r.past === 'boolean'
          ? [{ key: String(r.sleutel), fits: r.past, reason: String(r.reden ?? '').slice(0, 200) }] : []);
        return { content: 'Opgeslagen.', isError: false };
      },
      maxSteps: 2,
      maxTokens: 6000,
      effort: 'low',
    });
    return answers;
  }

  /**
   * Een foto van een kassabon lezen: winkel, datum, totaal, productregels (met categorie en of het
   * nodig of extra is) en kortingen. Alleen de foto gaat naar de AI. null: er is geen AI gekoppeld.
   */
  async readReceiptPhoto(image: ImageInput, today: string): Promise<ReceiptPhoto | null> {
    const active = this.config();
    if (!active) return null;
    const config = active.config;
    check(config.provider in visionModels, `${labelOf(config)} kan geen foto's lezen. Kies onder Meer → AI-aanbieder Claude, OpenAI of Mistral.`, 422);
    let found = null as ReceiptPhoto | null;
    const input = (model?: string) => ({
      system: `Je leest een foto van een Nederlandse kassabon voor het huishoudbudget. Neem de productregels over zoals ze op de bon staan, met aantal en het regelbedrag in euro (wat er voor die regel betaald moest worden, vóór kortingen onderaan). Kortingen, bonus en zegels onderaan zijn aparte regels met een negatief bedrag. Statiegeld is een gewone regel. Sla bonuskaart- en airmilesnummers, btw, betaalregels en wisselgeld over. Het totaal is wat er betaald is. Per product: een categorie, en of het nodig is (gewone boodschappen), extra (snoep, chips, koek, gebak, ijs, frisdrank, alcohol) of geen eten (schoonmaak, verzorging, cadeaus). Staat er geen jaar bij de datum, neem dan het jaar van vandaag. Is de foto onleesbaar of geen kassabon, roep lees_bon dan aan met een lege lijst regels. Roep lees_bon precies één keer aan.`,
      context: `Vandaag is het ${today}. Categorieën: ` + budgetCategories.map(c => `${c.key} (${c.label})`).join(', '),
      history: [], message: 'Lees deze kassabon.', images: [image], maxSteps: 2, maxTokens: 6000, ...(model ? { model } : {}),
      tools: [{
        name: 'lees_bon', description: 'Sla de gelezen kassabon op.',
        input: {
          type: 'object', required: ['winkel', 'datum', 'totaal', 'regels'], additionalProperties: false,
          properties: {
            winkel: { type: 'string', description: 'Naam van de winkel, bijv. "Lidl" of "Albert Heijn".' },
            datum: { type: 'string', description: 'Datum van de bon als JJJJ-MM-DD.' },
            totaal: { type: 'number', description: 'Betaald totaal in euro.' },
            regels: {
              type: 'array',
              items: {
                type: 'object', required: ['naam', 'aantal', 'bedrag'], additionalProperties: false,
                properties: {
                  naam: { type: 'string' }, aantal: { type: 'number' },
                  bedrag: { type: 'number', description: 'Regelbedrag in euro.' },
                  categorie: { type: 'string', enum: categoryKeys }, soort: { type: 'string', enum: kindKeys },
                },
              },
            },
            kortingen: {
              type: 'array',
              items: { type: 'object', required: ['naam', 'bedrag'], additionalProperties: false, properties: { naam: { type: 'string' }, bedrag: { type: 'number', description: 'Negatief bedrag in euro.' } } },
            },
          },
        },
      }],
      run: async (call: { name: string; input: unknown }) => {
        if (call.name !== 'lees_bon') return { content: 'Onbekende tool.', isError: true };
        const r = call.input as any;
        const cents = (v: unknown) => Math.round(Number(v) * 100);
        found = {
          shop: String(r?.winkel ?? '').trim().slice(0, 60),
          date: String(r?.datum ?? ''),
          totalCents: Number.isFinite(Number(r?.totaal)) ? cents(r.totaal) : 0,
          lines: (Array.isArray(r?.regels) ? r.regels : []).flatMap((l: any) => l && typeof l.naam === 'string' && Number.isFinite(Number(l.bedrag)) ? [{
            name: l.naam.trim().slice(0, 80), quantity: Number(l.aantal) > 0 ? Number(l.aantal) : 1, cents: cents(l.bedrag),
            ...(categoryKeys.includes(l.categorie) ? { category: l.categorie } : {}), ...(kindKeys.includes(l.soort) ? { kind: l.soort } : {}),
          }] : []).slice(0, 200),
          discounts: (Array.isArray(r?.kortingen) ? r.kortingen : []).flatMap((k: any) => k && typeof k.naam === 'string' && Number(k.bedrag) ? [{ name: k.naam.trim().slice(0, 80), cents: -Math.abs(cents(k.bedrag)) }] : []).slice(0, 50),
        };
        return { content: 'Opgeslagen.', isError: false };
      },
    });
    try {
      await converse(config, input());
    } catch (error) {
      // Kan het gekozen model geen foto's lezen, dan het fotomodel van dezelfde aanbieder.
      const fallback = visionModels[config.provider];
      if (!(error instanceof Problem) || error.status !== 422 || !fallback || fallback === modelOf(config)) throw error;
      await converse(config, input(fallback));
    }
    return found;
  }

  /**
   * Een recept aanpassen volgens een opmerking van het huishouden. Behoudt wat de opmerking niet
   * noemt. null: er is geen AI gekoppeld.
   */
  async adaptRecipe(recipe: Parameters<RecipeAdapter>[0], note: string): Promise<AdaptedRecipe | null> {
    const active = this.config();
    if (!active) return null;
    let result = null as AdaptedRecipe | null;
    await converse(active.config, {
      system: `Je past een recept aan voor een Nederlands huishouden. Volg de opmerking van de gebruiker. Gaat de opmerking over een onderdeel ("met kippenpoten in plaats van kippenbouten", "zonder paprika", "pittiger"), houd dan de rest van het recept gelijk en pas naam, ingrediënten en bereiding daarop aan. Is de opmerking een wens voor iets anders ("iets vegetarisch", "iets snels"), maak dan een passend nieuw gerecht. Hoeveelheden per portie (1 persoon). Gebruik gewone ingrediëntnamen zoals in de supermarkt (kippenpoten, tijm, aardappelen), zonder bijvoeglijke naamwoorden als "groot" of "vers". Eenheden: g, ml, st, el of tl. Geef bij elk ingrediënt een categorie. Roep nieuw_recept precies één keer aan.`,
      context: 'Huidig recept: ' + JSON.stringify(recipe),
      history: [],
      message: 'Opmerking: ' + note,
      tools: [{
        name: 'nieuw_recept', description: 'Sla het aangepaste recept op.',
        input: {
          type: 'object', required: ['naam', 'ingredienten'], additionalProperties: false,
          properties: {
            naam: { type: 'string' }, minuten: { type: 'integer' }, bereiding: { type: 'string', description: 'Korte bereiding in stappen.' },
            tags: { type: 'array', items: { type: 'string' } },
            ingredienten: {
              type: 'array', minItems: 1, maxItems: 30,
              items: {
                type: 'object', required: ['naam', 'hoeveelheid', 'eenheid'], additionalProperties: false,
                properties: {
                  naam: { type: 'string' }, hoeveelheid: { type: 'number', description: 'Per portie.' }, eenheid: { type: 'string', enum: ['g', 'ml', 'st', 'el', 'tl'] },
                  categorie: { type: 'string', enum: ['groente-fruit', 'aardappel', 'vlees', 'vis', 'vega', 'zuivel-eieren', 'kaas', 'brood', 'pasta-rijst', 'conserven', 'kruiden-sauzen', 'olie-azijn', 'bakken', 'diepvries', 'drinken', 'ontbijt', 'snacks', 'huishouden'] },
                },
              },
            },
          },
        },
      }],
      run: async call => {
        if (call.name !== 'nieuw_recept') return { content: 'Onbekende tool.', isError: true };
        const r = call.input as any;
        const ingredients = (Array.isArray(r?.ingredienten) ? r.ingredienten : []).flatMap((i: any) => i && typeof i.naam === 'string' && Number(i.hoeveelheid) > 0
          ? [{ name: i.naam.trim(), amount: Number(i.hoeveelheid), unit: String(i.eenheid ?? 'st'), ...(i.categorie ? { category: String(i.categorie) } : {}) }] : []);
        if (typeof r?.naam !== 'string' || !r.naam.trim() || !ingredients.length) return { content: 'Geef een naam en minstens één ingrediënt.', isError: true };
        result = { name: r.naam.trim().slice(0, 80), minutes: Number(r.minuten) || recipe.minutes, steps: String(r.bereiding ?? '').slice(0, 1500), tags: Array.isArray(r.tags) ? r.tags.map(String).slice(0, 8) : recipe.tags, ingredients };
        return { content: 'Opgeslagen.', isError: false };
      },
      maxSteps: 3,
      maxTokens: 6000,
      effort: 'low',
    });
    return result;
  }

  /**
   * Het avondeten voor de open dagen samenstellen: per dag een bekend recept (id) of een nieuw gerecht
   * met een zoekterm voor een receptensite. null: er is geen AI gekoppeld of het antwoord was onbruikbaar.
   */
  async planMenu(input: MenuRequest): Promise<MenuIdea[] | null> {
    const active = this.config();
    if (!active) return null;
    const dates = new Set(input.dates.map(d => d.date));
    const known = new Set(input.known.map(r => r.id));
    let result: MenuIdea[] | null = null;
    const started = Date.now();
    const reply = await converse(active.config, {
      system: `Je stelt het avondeten voor een Nederlands huishouden samen. Kies voor elke gevraagde datum precies één gerecht.
- Mix: een paar bekende recepten uit de lijst (vooral favorieten) en minstens de helft nieuwe gerechten die nog niet in de lijst staan, tenzij de wens iets anders vraagt.
- Afwisseling: niet twee keer dezelfde keuken of hetzelfde vlees achter elkaar, geen gerecht dat recent gegeten is, niets wat is afgekeurd.
- Wat in weggeklikt staat, wilde het huishouden kort geleden niet: stel dat niet voor, ook niets wat er sterk op lijkt (een andere carbonara, een andere Griekse salade).
- Past bij het seizoen en de dag: doordeweeks vooral snel (hooguit 35 minuten), in het weekend mag het meer werk zijn. Kindvriendelijk als er kinderen zijn.
- Houd je strikt aan het dieet en de uitsluitingen.
- Een nieuw gerecht krijgt een gewone Nederlandse naam en een zoekterm van 2 tot 4 woorden waarmee je het op een Nederlandse receptensite vindt (bijvoorbeeld "kip tikka masala", "andijvie stamppot spekjes"). Tags uit: vegetarisch, vis, kip, rund, varken, gehakt, snel, kindvriendelijk, italiaans, aziatisch, mexicaans, hollands, indiaas, soep, ovenschotel.
Roep menu precies één keer aan.`,
      context: JSON.stringify({ vandaag: input.today, huishouden: input.household, wens: input.wish || undefined, recent_gegeten: input.recent, favorieten: input.favorites, afgekeurd: input.disliked, weggeklikt: input.rejected?.length ? input.rejected : undefined, bekende_recepten: input.known }),
      history: [],
      message: 'Stel het menu voor op: ' + input.dates.map(d => `${d.day} ${d.date}`).join(', '),
      tools: [{
        name: 'menu', description: 'Het menu: per datum een bekend recept of een nieuw gerecht.',
        input: {
          type: 'object', required: ['dagen'], additionalProperties: false,
          properties: {
            dagen: {
              type: 'array', minItems: 1, maxItems: 14,
              items: {
                type: 'object', required: ['datum'], additionalProperties: false,
                properties: {
                  datum: { type: 'string', description: 'JJJJ-MM-DD' },
                  bekend: { type: 'string', description: 'id van een bekend recept, of leeg bij een nieuw gerecht' },
                  naam: { type: 'string', description: 'Naam van het nieuwe gerecht' },
                  zoekterm: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
      }],
      run: async call => {
        if (call.name !== 'menu') return { content: 'Onbekende tool.', isError: true };
        const days = Array.isArray((call.input as any)?.dagen) ? (call.input as any).dagen : [];
        const ideas: MenuIdea[] = [];
        for (const d of days) {
          if (!d || !dates.has(d.datum) || ideas.some(i => i.date === d.datum)) continue;
          if (typeof d.bekend === 'string' && known.has(d.bekend)) ideas.push({ date: d.datum, recipeId: d.bekend });
          else if (typeof d.naam === 'string' && d.naam.trim()) {
            ideas.push({ date: d.datum, name: d.naam.trim().slice(0, 80), query: String(d.zoekterm || d.naam).trim().slice(0, 60), tags: Array.isArray(d.tags) ? d.tags.map(String).slice(0, 6) : [] });
          }
        }
        if (!ideas.length) {
          console.error('Menu met AI: onbruikbare dagen', JSON.stringify(days).slice(0, 300));
          return { content: 'Geef voor de gevraagde datums een bekend recept-id of een naam.', isError: true };
        }
        result = ideas;
        return { content: 'Opgeslagen.', isError: false };
      },
      maxSteps: 3,
      // Ruim: denkende modellen gebruiken een deel voor hun redenering.
      maxTokens: 8000,
      effort: 'low',
    });
    console.log(`Menu met AI: ${result ? (result as MenuIdea[]).length + ' dagen' : 'geen menu'} in ${Math.round((Date.now() - started) / 1000)} s${result ? '' : '; antwoord: ' + String(reply).slice(0, 200)}`);
    return result;
  }

  /** Verwerk een chatbericht: met een taalmodel als dat gekoppeld is, anders met vaste commando's. */
  async chat(channel: string, message: string, kind: ToolContext['channel'] = 'chat'): Promise<ChatResult> {
    check(typeof message === 'string' && message.trim() && message.length <= 2000, 'Typ een bericht (maximaal 2000 tekens).');
    const text = message.trim();
    const active = this.config();
    let reviewId: string | undefined;
    const ctx: ToolContext = { channel: kind, pendingReview: id => { reviewId = id; } };
    let reply: string;
    if (sendPhrase.test(normalize(text))) {
      // "Naar Picnic sturen" getypt: niet aan een taalmodel geven, maar tonen wat er echt klaarstaat, met de knop.
      reply = await this.#readyToSend(ctx);
    } else if (!active) {
      reply = await this.#commands(text, ctx);
    } else {
      const app = this.#app;
      const history = app.store.chat(channel, 10).map(t => ({ role: t.role, content: t.content }));
      reply = await converse(active.config, {
        system, context: await this.#context(), history, message: text,
        tools: tools.filter(t => !t.needsHostApproval).map(t => ({ name: t.name, description: t.description, input: t.input })),
        run: async call => {
          try {
            const result = await runTool(app, call.name, call.input, ctx);
            console.log(`Chat-tool ${call.name}: ok`);
            return { content: JSON.stringify(result), isError: false };
          } catch (error) {
            console.log(`Chat-tool ${call.name}: ${error instanceof Problem ? error.message : 'fout'}`);
            if (!(error instanceof Problem)) console.error('Tool', call.name, error);
            return { content: error instanceof Problem ? error.message : 'De bewerking is mislukt.', isError: true };
          }
        },
      });
      // Belooft het antwoord de knop zonder dat er in deze beurt iets berekend is: de echte stand erbij, met de knop.
      if (!reviewId && /naar picnic sturen/i.test(reply)) {
        const ready = await this.#readyToSend(ctx).catch(() => null);
        if (ready && reviewId) reply += '\n\n' + ready;
      }
    }
    this.#app.store.addChat(channel, 'user', text);
    this.#app.store.addChat(channel, 'assistant', reply);
    return { reply, ai: !!active, ...(reviewId ? { reviewId } : {}) };
  }

  /** Wat er nu echt naar Picnic zou gaan (berekend door Weekmand, niet door een taalmodel). */
  async #readyToSend(ctx: ToolContext) {
    const app = this.#app;
    if (!app.shop.ready()) return 'Weekmand is niet aangemeld bij Picnic; meld je aan onder Meer.';
    const plan = await app.currentPlan();
    const changes = plan.lines.filter(l => l.add || l.remove);
    const missing = plan.missing.map(m => m.name);
    const note = missing.length ? `\nLet op: voor ${missing.join(', ')} is nog geen product gekoppeld, dus dat komt niet mee. Noem een product of koppel er een in de app (Mand).` : '';
    if (!changes.length) return 'Er staat niets klaar om te sturen: je Picnic-mand is al compleet.' + note;
    ctx.pendingReview?.(plan.id);
    return 'Dit gaat naar Picnic:\n' + changes.map(l => `${l.add ? '+' + l.add : '−' + l.remove} ${l.product}`).join('\n')
      + `\nTotaal daarna: ${euro(plan.totalCents)}.` + note + '\nDruk op "Naar Picnic sturen" om het door te voeren.';
  }

  async #context() {
    const app = this.#app;
    const h = app.household;
    const delivery = await app.delivery().catch(() => null);
    const next = delivery?.next;
    return [
      `Vandaag is het ${longDate(app.now())} (${localDate(app.now())}).`,
      `Huishouden: ${h.adults} volwassenen, ${h.children} kinderen, ${h.toddlers} dreumesen (${portions(h)} porties per maaltijd), budget ${euro(h.budget * 100)} per bestelling${h.vegetarian ? ', vegetarisch' : ''}.`,
      `Winkel: ${app.shop.label}${app.shop.ready() ? '' : ' (niet aangemeld)'}.`,
      next ? `Volgende bezorging: ${longDate(next.windowStart)} ${clock(next.windowStart)}; wijzigen kan tot ${longDate(next.cutOff)} ${clock(next.cutOff)}.` : 'Geen bezorgmoment bekend.',
      ...this.#missingNote(),
    ].join('\n');
  }

  /** Feiten uit de laatste mandberekening, zodat het taalmodel niet op zijn eigen eerdere berichten leunt. */
  #missingNote() {
    const review = this.#app.store.get<{ plan?: { missing?: { name: string }[] } } | null>('review', null);
    const missing = review?.plan?.missing?.map(m => m.name) ?? [];
    return missing.length ? [`Ingrediënten van het menu zonder product (die komen nu NIET in de mand): ${missing.join(', ')}. Zoek een product met search_products (korte zoekterm zonder maat) en koppel het met link_product.`] : [];
  }

  /** Vaste Nederlandse commando's voor als er geen taalmodel is gekoppeld. */
  async #commands(text: string, ctx: ToolContext): Promise<string> {
    const app = this.#app;
    // Splits alleen tussen losse opdrachten ('voeg … toe en haal … eruit'), niet binnen een wens met komma's.
    const parts = text.replace(/[.!?]+$/, '').split(/\s*(?:;|(?:,|\ben)\s+(?=(?:haal|verwijder|voeg|zet|doe|schrap)\b))\s*/i).filter(Boolean);
    const replies: string[] = [];
    let changedList = false;
    for (const part of parts) {
      const t = normalize(part);
      let m: RegExpExecArray | null;
      if (/^(hulp|help|\?|wat kun je)/.test(t)) {
        replies.push(helpText);
      } else if (/(menu|wat eten we|wat staat er)/.test(t) && /(stel|maak|nieuw)/.test(t)) {
        const wish = t.replace(/.*menu\s*/, '');
        await app.proposeMenu({ wish });
        replies.push(formatMenu(await app.menu()));
      } else if (/(menu|wat eten we|wat staat er)/.test(t)) {
        replies.push(formatMenu(await app.menu()));
      } else if ((m = /^(?:voeg|doe|zet)\s+(.+?)\s+(?:toe|erbij|in de mand|op de lijst)$/.exec(t)) || (m = /^(?:extra|ook)\s+(.+)$/.exec(t))) {
        const items = m[1].split(/\s+en\s+/).map(s => parseItem(s));
        replies.push('Op de lijst: ' + (await app.addItems(items)).join(', ') + '.');
        changedList = true;
      } else if ((m = /^(?:haal|verwijder|schrap)\s+(?:de |het )?(.+?)(?:\s+(?:eruit|weg|eraf|van de lijst))?$/.exec(t))) {
        replies.push(...(await app.removeItems(m[1].split(/\s+en\s+(?:de |het )?/))));
        changedList = true;
      } else if ((m = /^(?:de |het )?(.+?) (?:is |zijn )?op$/.exec(t)) || (m = /^op:?\s+(.+)$/.exec(t))) {
        const result = app.markOut(m[1]);
        replies.push(`Genoteerd: ${result.name} is op.`);
      } else if (/(voorraad|bijna op)/.test(t)) {
        const p = await app.pantryStatus();
        replies.push(p.low.length ? 'Bijna of helemaal op: ' + p.low.map(l => `${l.name} (${l.status})`).join(', ') + '.' : 'Er is niets als (bijna) op gemeld.');
      } else if (/(mand|boodschappen|bestelling)/.test(t)) {
        changedList = true;
      } else {
        replies.push('Dat begrijp ik niet zonder gekoppeld taalmodel. ' + helpText);
      }
    }
    if (changedList) {
      const plan = await app.currentPlan();
      if (plan.lines.some(l => l.add || l.remove)) ctx.pendingReview?.(plan.id);
      replies.push(formatPlan(planSummary(plan)));
    }
    return replies.join('\n\n');
  }
}

const helpText = 'Zonder AI-koppeling begrijp ik: "menu", "stel een menu voor (wens)", "mand", "voorraad", "melk is op", "voeg een krat pils toe", "haal de kipfilet eruit".';

function parseItem(text: string) {
  const m = /^(\d+(?:[.,]\d+)?)\s*(g|gram|kg|kilo|ml|l|liter|st|stuks?)?\s+(.+)$/.exec(text.trim());
  if (m && m[2]) return { name: m[3], amount: Number(m[1].replace(',', '.')), unit: m[2] };
  if (m) return { name: m[3], quantity: Math.max(1, Math.round(Number(m[1]))) };
  return { name: text.replace(/^(een|1)\s+/, '') };
}

export function formatMenu(menu: Awaited<ReturnType<Weekmand['menu']>>) {
  const line = (d: { day: string; date: string; meal: { name: string; servings?: number; status?: string } | null }) =>
    `${d.day.slice(0, 2)} ${d.date.slice(8)}-${d.date.slice(5, 7)}: ${d.meal ? `${d.meal.name}${d.meal.servings !== undefined ? ` (${d.meal.servings} p.)` : ''}${d.meal.status === 'proposed' ? ' · voorstel' : ''}` : '—'}`;
  const week = menu.thisWeek.filter(d => d.ordered);
  return [
    ...(week.length ? ['Deze week (besteld):', ...week.map(line), ''] : []),
    week.length ? 'Volgende bestelling:' : 'Menu:', ...menu.days.map(line),
  ].join('\n');
}

export function formatPlan(s: ReturnType<typeof planSummary>) {
  const ordered = s.already_ordered;
  const placed = ordered ? `Al besteld voor ${ordered.delivery}: ${ordered.total} (${ordered.products} producten).` : null;
  if (!s.changes.length) {
    return [
      ...(placed ? [placed, `Alles voor ${s.window} zit in de bestelling${s.cart_total_after !== euro(0) ? ` of in de mand (${s.cart_total_after})` : ''}.`]
        : [`De mand is compleet voor ${s.window}. Totaal ${s.cart_total_after} (budget ${s.budget}).`]),
      ...(s.missing_products.length ? ['Nog niet gekoppeld: ' + s.missing_products.join('; ')] : []),
    ].join('\n');
  }
  const lines = s.changes.slice(0, 25).map(c => `${'add' in c ? '+' + c.add : '−' + c.remove} ${c.product} (${c.price})`);
  return [
    ...(placed ? [placed, `Dit ontbreekt nog voor ${s.window}:`] : [`Wijzigingen voor ${s.window}:`]), ...lines,
    ...(s.changes.length > 25 ? [`… en nog ${s.changes.length - 25} regels`] : []),
    placed ? `Nieuwe mand daarna: ${s.cart_total_after}; reken die in de Picnic-app af vóór de deadline${s.over_budget ? ' (samen boven budget)' : ''}.`
      : `Mand daarna: ${s.cart_total_after} (budget ${s.budget})${s.over_budget ? ' — boven budget' : ''}.`,
    ...(s.stock_questions.length ? ['Klopt dit nog? ' + s.stock_questions.join(' ')] : []),
    ...(s.missing_products.length ? ['Niet gevonden: ' + s.missing_products.join('; ')] : []),
  ].join('\n');
}

export { dayName };
