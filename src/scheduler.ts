import { cutoffNotice, ratingNotice } from './actions.ts';
import type { Notice, Weekmand } from './app.ts';
import { addDays, localDate, weekday, zonedTime } from './time.ts';

export type StoredNotice = Notice & { at: string };

/**
 * Bewaar meldingen voor de webapp en stuur ze door naar ntfy (optioneel, alleen tekst en een
 * link: nooit tokens in een bericht via een externe dienst). Telegram en Home Assistant
 * abonneren zich zelf op dezelfde 'notify'-gebeurtenis.
 */
export function wireNotices(app: Weekmand, publicUrl?: string) {
  app.events.on('notify', (notice: Notice) => {
    app.store.update<StoredNotice[]>('notices', [], list => [{ ...notice, at: new Date(app.now()).toISOString() }, ...list].slice(0, 20));
    const ntfy = process.env.NTFY_URL;
    if (ntfy) {
      fetch(ntfy, {
        method: 'POST', body: notice.text, signal: AbortSignal.timeout(10_000),
        headers: { Title: 'Weekmand', Tags: 'shopping_cart', ...(publicUrl ? { Click: publicUrl } : {}), ...(process.env.NTFY_TOKEN ? { Authorization: 'Bearer ' + process.env.NTFY_TOKEN } : {}) },
      }).catch(error => console.error('ntfy:', (error as Error).message));
    }
  });
}

/**
 * Elke minuut: gegeten maaltijden van de voorraad afhalen, vóór de wijzigdeadline het
 * huishouden een seintje geven, Picnic-leveringen ophalen en wekelijks de database opruimen.
 */
export class Scheduler {
  #app: Weekmand;
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  /** Na een herstart al eerder bijwerken (na 4 uur in plaats van 12). */
  #importedOnce = false;
  warnHours: number;

  constructor(app: Weekmand, warnHours = Number(process.env.CUTOFF_WARNING_HOURS || 4)) {
    this.#app = app;
    this.warnHours = warnHours > 0 && warnHours < 48 ? warnHours : 4;
  }

  start() {
    setTimeout(() => void this.tick(), 15_000).unref();
    this.#timer = setInterval(() => void this.tick(), 60_000);
    this.#timer.unref();
  }
  stop() { if (this.#timer) clearInterval(this.#timer); }

  async tick() {
    if (this.#busy) return;
    this.#busy = true;
    const app = this.#app;
    try {
      app.consumePastMeals();
      await this.#cutoff();
      // 's Ochtends na een bestelde maaltijd: hoe was het? (één keer per maaltijd)
      const today = localDate(app.now());
      if (process.env.RATE_PROMPTS !== 'off' && app.now() >= zonedTime(today, 10)) {
        const notice = ratingNotice(app, addDays(today, -1));
        if (notice) app.notify(notice);
      }
      if (app.shopMode === 'picnic' && app.picnic.ready()) {
        const last = app.store.get<number>('lastImport', 0);
        // Twee keer per dag: nieuwe bezorgingen (voorraad) en Picnic-recepten. Is een bestelde
        // bezorging net geweest, dan meteen (en elk half uur opnieuw tot Picnic hem als bezorgd toont).
        const since = app.now() - last;
        if (since > (this.#importedOnce ? 12 : 4) * 36e5 || (app.deliveryImportDue() && since > 30 * 60_000)) {
          this.#importedOnce = true;
          app.store.set('lastImport', app.now());
          await app.importHistory().catch(error => console.error('Picnic-import:', error.message));
          await app.importPicnicRecipes().catch(error => console.error('Picnic-recepten:', error.message));
        }
        // Eén keer per dag maten en aanbiedingsprijzen bijwerken, zodat het overzicht zelf snel blijft.
        if (app.now() - app.store.get<number>('lastPriceRefresh', 0) > 24 * 36e5) {
          app.store.set('lastPriceRefresh', app.now());
          await app.refreshPrices().catch(error => console.error('Prijzen:', error.message));
        }
        // Automatisch gekozen producten laten nakijken door de AI: elk kwartier een portie, tot alles gezien is.
        if (app.linkReviewDue() && app.now() - app.store.get<number>('linkReviewLastTry', 0) > 15 * 60_000) {
          app.store.set('linkReviewLastTry', app.now());
          await app.reviewLinks().catch(error => console.error('Producten nakijken:', error.message));
        }
      }
      // Elke vier uur nieuwe AH-kassabonnen; houdt meteen de AH-koppeling actief.
      if (app.ah.linked && app.now() - app.store.get<number>('ahLastTry', 0) > 4 * 36e5) {
        app.store.set('ahLastTry', app.now());
        const result = await app.importAhReceipts().catch(error => { console.error('AH-kassabonnen:', error.message); return null; });
        for (const r of result?.receipts ?? []) {
          app.notify({ key: 'ah-receipt-' + r.id, text: `AH-kassabon van ${r.date.slice(0, 10)}: ${r.counted.length} producten bij de voorraad geteld${r.unmatched.length ? `, ${r.unmatched.length} niet herkend (${r.unmatched.slice(0, 3).join(', ')}${r.unmatched.length > 3 ? ', …' : ''}). Koppel ze onder Meer → Albert Heijn.` : ''}.` });
        }
      }
      // Elke vier uur nieuwe Lidl-bonnen; houdt ook de Lidl-koppeling actief.
      if (app.lidl.linked && app.now() - app.store.get<number>('lidlLastTry', 0) > 4 * 36e5) {
        app.store.set('lidlLastTry', app.now());
        const result = await app.importLidlReceipts().catch(error => { console.error('Lidl-bonnen:', error.message); return null; });
        for (const r of result?.receipts ?? []) {
          app.notify({ key: 'lidl-receipt-' + r.id, text: `Lidl-bon van ${r.date.slice(0, 10)}: ${r.counted.length} producten bij de voorraad geteld${r.unmatched.length ? `, ${r.unmatched.length} niet herkend (${r.unmatched.slice(0, 3).join(', ')}${r.unmatched.length > 3 ? ', …' : ''}). Koppel ze onder Meer → Lidl Plus.` : ''}.` });
        }
      }
      // Onbekende bonregels die de AI nog niet zag (ook van vóór een update): hooguit eens per uur.
      if ((app.ah.linked || app.lidl.linked) && app.now() - app.store.get<number>('receiptMatchLastTry', 0) > 36e5 && app.unmatchedReceiptLines().length) {
        app.store.set('receiptMatchLastTry', app.now());
        const r = await app.matchReceiptLines().catch(error => { console.error('Bonregels koppelen:', error.message); return null; });
        if (r?.matched.length) {
          app.notify({ text: `De AI heeft ${r.matched.length} ${r.matched.length === 1 ? 'regel' : 'regels'} van je kassabonnen herkend en bij de voorraad geteld${r.unknown.length ? `; ${r.unknown.length} bleef onbekend (${r.unknown.slice(0, 3).join(', ')}). Koppel die zelf onder Meer → Albert Heijn of Lidl Plus.` : '.'}` });
        }
      }
      // Budget, twee keer per dag: nieuwe aankopen en een stuk oudere bonnen uitsplitsen.
      if (app.now() - app.store.get<number>('spendLastTry', 0) > 12 * 36e5) {
        app.store.set('spendLastTry', app.now());
        if (app.picnic.ready() || app.ah.linked || app.lidl.linked) await app.syncSpending({ details: 12 }).catch(error => console.error('Budget:', error.message));
      }
      // Elk uur (zonder Picnic): producten laten indelen en een seintje bij het budget.
      if (app.now() - app.store.get<number>('labelLastTry', 0) > 36e5) {
        app.store.set('labelLastTry', app.now());
        await app.labelProducts().catch(error => console.error('Producten indelen:', error.message));
        app.budgetAlerts();
      }
      // Eén keer per dag (of als de voorraad verse internetrecepten onder 12 zakt): pool rustig aanvullen.
      const webInterval = app.freshWebRecipeCount() < 12 ? 6 * 36e5 : 24 * 36e5;
      if (process.env.WEB_RECIPES !== 'off' && app.now() - app.store.get<number>('webRecipesLastTry', 0) > webInterval) {
        app.store.set('webRecipesLastTry', app.now());
        await app.refreshWebRecipes({ count: 8 }).catch(error => console.error('Internetrecepten:', (error as Error).message));
      }
      if (weekday(today) === 0 && app.store.get<string>('lastMaintenance', '') !== today && new Date(app.now()).getUTCHours() >= 2) {
        app.store.set('lastMaintenance', today);
        app.store.maintain(new Date(app.now() - 90 * 86_400_000).toISOString());
      }
    } catch (error) {
      console.error('Planner:', (error as Error).message);
    } finally {
      this.#busy = false;
    }
  }

  async #cutoff() {
    const app = this.#app;
    // Alleen bij de echte Picnic: de demowinkel heeft elke dag een deadline. Testen kan via de webapp.
    if (app.shopMode !== 'picnic' || !app.shop.ready()) return;
    const delivery = await app.delivery();
    const slot = delivery.next;
    if (!slot || delivery.hoursLeft === null) return;
    if (delivery.hoursLeft > this.warnHours || delivery.hoursLeft <= 0.05) return;
    if (app.store.wasNotified('cutoff-' + slot.id)) return;
    const notice = await cutoffNotice(app);
    if (notice) app.notify(notice);
  }
}
