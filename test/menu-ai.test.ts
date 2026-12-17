import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferWebTags, previewRecipe, searchResults } from '../src/recipe-import.ts';
import type { WebRecipeHit } from '../src/recipe-import.ts';
import { runTool } from '../src/tools.ts';
import { makeApp } from './helpers.ts';

function webHit(app: ReturnType<typeof makeApp>['app'], name: string, url: string, site: string, ingredients: string[], tags: string[] = ['Hoofdgerecht'], minutes = 25): WebRecipeHit {
  const preview = previewRecipe({ name, servings: 4, minutes, tags, steps: ['Bereid het gerecht.'], url, ingredients }, app.catalog);
  preview.tags = inferWebTags(preview, app.catalog);
  return { preview, site };
}

test('weekmenu mixt standaard internetrecepten met eigen favorieten volgens instelbare verhouding (zonder AI)', async () => {
  const { app } = makeApp();
  // Twee eigen favorieten (duimpje omhoog op eerder gegeten maaltijden).
  app.store.saveMeal({ date: '2026-10-01', recipeId: 'pasta-carbonara', servings: 2, status: 'approved' });
  app.rateMeal('2026-10-01', 'up');
  const own = app.catalog.addRecipe({
    name: 'Eigen curry van oma', tags: ['indiaas', 'vegetarisch'], minutes: 30, steps: '1. Kook rijst.',
    ingredients: [{ name: 'rijst', amount: 80, unit: 'g' }, { name: 'kokosmelk', amount: 100, unit: 'ml' }],
  }, 'user');

  const webPool = [
    webHit(app, 'Kip tikka masala', 'https://www.lekkerensimpel.com/kip-tikka-masala/', 'Lekker en Simpel', ['500 gram kippendijfilet', '400 ml kokosmelk', '300 gram rijst']),
    webHit(app, 'Mexicaanse wraps met gehakt', 'https://www.leukerecepten.nl/recepten/mexicaanse-wraps/', 'Leuke Recepten', ['400 gram gehakt', '8 wraps', '1 paprika']),
    webHit(app, 'Zalm uit de oven met broccoli', 'https://www.lekkerensimpel.com/zalm-uit-de-oven/', 'Lekker en Simpel', ['400 gram zalmfilet', '500 gram broccoli', '600 gram aardappelen']),
    webHit(app, 'Griekse ovenschotel met feta', 'https://www.leukerecepten.nl/recepten/griekse-ovenschotel/', 'Leuke Recepten', ['200 gram feta', '400 gram tomatenblokjes', '300 gram pasta']),
  ];
  let discoverCalls = 0;
  app.webDiscover = async () => { discoverCalls++; return webPool; };

  // Standaard 40% favorieten op 5 dagen = 2 favorieten + 3 internetrecepten (geen ingebouwde nood-fallback).
  const menu = await app.proposeMenu();
  assert.equal(discoverCalls, 1, 'haalde direct internetrecepten op zonder AI');
  const meals = menu.days.filter(d => d.inOrder && d.meal).map(d => app.catalog.recipe(d.meal!.id)!);
  assert.equal(meals.length, 5);
  const favCount = meals.filter(r => r.id === 'pasta-carbonara' || r.id === own.id).length;
  const webCount = meals.filter(r => r.source === 'web').length;
  assert.equal(favCount, 2, '40% van 5 dagen = 2 favorieten/eigen recepten');
  assert.equal(webCount, 3, '60% van 5 dagen = 3 internetrecepten');
  assert.match((menu as { note?: string }).note!, /3 van internet.*2 uit je favorieten/);

  // 0% favorieten: alles van internet.
  app.setHousehold({ favoriteShare: 0 });
  const onlyWeb = await app.proposeMenu({ replace: true });
  const webMeals = onlyWeb.days.filter(d => d.inOrder && d.meal).map(d => app.catalog.recipe(d.meal!.id)!);
  assert.ok(webMeals.filter(r => r.source === 'web').length >= 4, 'bij 0% favorieten komen alle beschikbare dagen van internet');
});

test('ingebouwde recepten alleen als nood-fallback wanneer geen internetrecepten bereikbaar zijn', async () => {
  const { app } = makeApp();
  const menu = await app.proposeMenu();
  assert.equal(menu.days.filter(d => d.inOrder && d.meal).length, app.household.days);
  assert.equal((menu as { note?: string }).note, undefined);
});

test('opnieuw voorstellen geeft andere gerechten (pas voorgestelde tellen minder)', async () => {
  let overlap = 0;
  for (let round = 0; round < 10; round++) {
    const { app } = makeApp();
    const first = (await app.proposeMenu()).days.filter(d => d.meal).map(d => d.meal!.id);
    const second = (await app.proposeMenu({ replace: true })).days.filter(d => d.meal).map(d => d.meal!.id);
    overlap += second.filter(id => first.includes(id)).length / first.length;
  }
  assert.ok(overlap / 10 < 0.35, `gemiddeld ${Math.round(overlap * 10)}% dezelfde gerechten`);
});

test('vervangen kiest direct een nieuw internetrecept zonder AI-wachttijd', async () => {
  const { app } = makeApp();
  await app.setMeal({ date: '2026-11-12', recipeId: 'shakshuka', servings: 2 });
  await app.setMeal({ date: '2026-11-13', recipeId: 'pasta-carbonara', servings: 2 });
  app.webDiscover = async () => [
    webHit(app, 'Kip tikka masala', 'https://www.lekkerensimpel.com/kip-tikka-masala/', 'Lekker en Simpel', ['500 gram kippendijfilet', '400 ml kokosmelk', '300 gram rijst']),
  ];

  const r = await app.replaceMeals({ dates: ['2026-11-12'] });
  assert.deepEqual(r.map(x => [x.from, x.to, x.how]), [['Shakshuka met pita', 'Kip tikka masala', 'ander recept']]);
  const meal = app.store.meal('2026-11-12')!;
  assert.deepEqual([app.catalog.recipe(meal.recipeId)!.source, meal.status, meal.servings], ['web', 'proposed', 2]);
  assert.equal(app.store.meal('2026-11-13')!.recipeId, 'pasta-carbonara', 'de rest blijft staan');

  // Nog eens vervangen zonder nieuwe webrecepten: kiest iets anders, nooit het huidige of het weggeklikte gerecht.
  app.webDiscover = async () => [];
  const tikkaId = meal.recipeId;
  const [again] = await app.replaceMeals({ dates: ['2026-11-12'] });
  assert.equal(again.from, 'Kip tikka masala');
  assert.ok(!['shakshuka', tikkaId].includes(app.store.meal('2026-11-12')!.recipeId));
});

test('AI-zoekassistent: search_web_recipes zoekt echte internetrecepten op vraag', async () => {
  const { app } = makeApp();
  const queries: string[] = [];
  app.webSearch = async (query) => {
    queries.push(query);
    return [webHit(app, 'Bloemkool ovenschotel met kaas', 'https://www.leukerecepten.nl/recepten/bloemkool-ovenschotel/', 'Leuke Recepten', ['1 bloemkool', '200 gram kaas', '600 gram aardappelen'])];
  };
  const out = await runTool(app, 'search_web_recipes', { query: 'bloemkool ovenschotel' }, { channel: 'chat' }) as any;
  assert.deepEqual(queries, ['bloemkool ovenschotel']);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].name, 'Bloemkool ovenschotel met kaas');
  assert.equal(out.results[0].site, 'Leuke Recepten');
  assert.ok(out.results[0].tags.includes('oven'));
  assert.ok(out.results[0].tags.includes('vegetarisch'));
});

test('receptensite: links uit de zoekresultaten, in volgorde en zonder dubbele', () => {
  const html = `<nav><a href="https://www.lekkerensimpel.com/bakken/">Bakken</a></nav>
    <a href="https://www.lekkerensimpel.com/kip-tikka-masala/" rel="bookmark" class="post-item__anchor"><h2>Kip tikka masala</h2></a>
    <a class="post-item__anchor" href="https://www.lekkerensimpel.com/tikka-masala-wraps/">x</a>
    <a href="https://www.lekkerensimpel.com/kip-tikka-masala/" class="post-item__anchor">dubbel</a>
    <a href="https://evil.example/x/" class="post-item__anchor">vreemd</a>`;
  assert.deepEqual(searchResults(html), ['https://www.lekkerensimpel.com/kip-tikka-masala/', 'https://www.lekkerensimpel.com/tikka-masala-wraps/']);
});
