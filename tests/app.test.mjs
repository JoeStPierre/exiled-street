// Tests for the map math, links and table sorting in app.js. Run:  node --test tests/app.test.mjs
// app.js is a browser script, so it's loaded into a sandbox with a fake page around it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadApp() {
  const fakeEl = new Proxy(function () {}, {
    get: (_, k) => (k === "style" || k === "dataset" || k === "classList" ? fakeEl : fakeEl),
    set: () => true,
    apply: () => fakeEl,
  });
  const ctx = vm.createContext({
    console, Math, JSON, Date, Map, Set, Proxy, isFinite, Number, String, Array, Object, URLSearchParams, CSS: { escape: (s) => s },
    document: { getElementById: () => fakeEl, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false }),
    addEventListener() {}, innerWidth: 1440, innerHeight: 900,
  });
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8").replace(/\ninit\(\);\s*$/, "\n");
  vm.runInContext(src, ctx);
  return (expr) => vm.runInContext(expr, ctx);
}
const app = loadApp();

test("median and weighted median", () => {
  assert.equal(app("median([3, 1, 2])"), 2);
  assert.equal(app("median([1, 2, 3, 4])"), 2.5);
  assert.equal(app("weightedMedian([[1, 1], [5, 10], [9, 1]])"), 5);
  assert.equal(app("weightedMedian([[100, 0], [4, 3]])"), 4);
});

test("treemap fills the box exactly, without overlaps", () => {
  const tiles = app(`squarify([50, 30, 10, 5, 3, 2].map((value, i) => ({ value, i })), 0, 0, 400, 300)`);
  assert.equal(tiles.length, 6);
  const area = tiles.reduce((s, t) => s + t.w * t.h, 0);
  assert.ok(Math.abs(area - 400 * 300) < 1e-6);
  for (const t of tiles) {
    assert.ok(t.x >= -1e-9 && t.y >= -1e-9 && t.x + t.w <= 400 + 1e-6 && t.y + t.h <= 300 + 1e-6);
    assert.ok(Math.abs(t.w * t.h - (t.value / 100) * 120000) < 1e-6, "area matches value");
  }
  for (const a of tiles) for (const b of tiles) {
    if (a === b) continue;
    const overlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 1e-6 &&
                    Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 1e-6;
    assert.ok(!overlap, "tiles overlap");
  }
  assert.equal(app("squarify([], 0, 0, 100, 100).length"), 0);
});

test("number formatting", () => {
  assert.equal(app("fmtNum(1234567)"), "1.23M");
  assert.equal(app("fmtNum(12345)"), "12.3k");
  assert.equal(app("fmtNum(246)"), "246");
  assert.equal(app("fmtNum(7.64)"), "7.64");
  assert.equal(app("fmtPct(12.4)"), "+12%");
  assert.equal(app("fmtPct(-3.21)"), "-3.2%");
  assert.equal(app("fmtPct(0.01)"), "0.0%");
  assert.equal(app("fmtPct(null)"), "n/a");
  assert.equal(app('fmtIn(0.005, "div")'), "200 per div");   // cheap things read the other way round
  assert.equal(app('fmtIn(2.5, "ex")'), "2.50 ex");
});

// A small made-up league: every item rises 10% over the day except "Star", which rises 32%.
// Against the market (the typical item), Star is up 20% and the rest are flat.
function fakeLeague(hours = 30, launchedAt = 0) {
  const H = Array.from({ length: hours }, (_, i) => i * 3600);
  const series = (from, to) => H.map((_, i) => (i < launchedAt ? null : i < hours - 24 ? from : to));
  const vol = H.map((_, i) => (i < launchedAt ? 0 : 100));
  const item = (id, from, to, cat = "Runes") => ({
    id, name: id, cat, icon: "", p: series(from, to), v: vol, n: vol, ds: vol, db: vol, pairs: [10, 0, 0, 0],
  });
  const items = [item("Metadata/Items/Currency/CurrencyAddModToRare", 1, 1, "Currency"),
                 item("Metadata/Items/Currency/CurrencyModValues", 200, 200, "Currency"),
                 item("Metadata/Items/Currency/CurrencyRerollRare", 10, 10, "Currency")];
  for (let i = 0; i < 25; i++) items.push(item("Rune" + i, 10, 11));
  items.push(item("Star", 10, 13.2));
  return { generated: 0, hours: H, leagues: { L: { divine: H.map((_, i) => (i < launchedAt ? null : 200)), items } } };
}

test("change vs market removes the market-wide move", () => {
  app(`state.data = ${JSON.stringify(fakeLeague())}; state.league = "L"; state.window = 24;`);
  const r = app(`(() => { const all = computeAll(); const g = (id) => all.rows.find((r) => r.id === id);
    return { mkt: all.mkt, star: g("Star").chMkt, starEx: g("Star").chEx, rune: g("Rune3").chMkt, price: g("Star").exNow }; })()`);
  assert.ok(Math.abs(r.starEx - 0.32) < 1e-9, "Star +32% in Exalted");
  assert.ok(Math.abs(r.star - 0.2) < 1e-9, "Star +20% vs market");
  assert.ok(Math.abs(r.rune) < 1e-9, "ordinary items flat vs market");
  assert.ok(Math.abs(r.price - 13.2) < 1e-9);
});

test("a league younger than the window still gets changes (from its first hours)", () => {
  // League launched 20 hours ago, the window is 7 days: compare with its first traded hours.
  app(`state.data = ${JSON.stringify(fakeLeague(30, 10))}; state.league = "L"; state.window = 168;`);
  const r = app(`(() => { const all = computeAll(); return { rows: all.rows.length,
    star: all.rows.find((r) => r.id === "Star").chEx, hours: all.leagueHours }; })()`);
  assert.equal(r.hours, 20);
  assert.ok(r.rows > 0);
  assert.ok(r.star != null && isFinite(r.star));
});

test("links: the address bar round-trips the view", () => {
  const base = `{ league: "Main", defaultLeague: "Main", window: 24, currency: "auto", colour: "market",
                  view: "map", zoom: null, search: "", sort: { key: "vol", dir: -1 } }`;
  // Default view: empty hash, so plain links stay short.
  assert.equal(app(`hashFromState(${base}, null)`), "");
  const st = `Object.assign(${base}, { league: "HC Main", window: 168, currency: "div", colour: "demand",
               view: "table", zoom: "Currency", search: "omen", sort: { key: "c24", dir: 1 } })`;
  const h = app(`hashFromState(${st}, "Omen of Light")`);
  assert.equal(h, "lg=HC+Main&w=168&cur=div&col=demand&v=table&z=Currency&q=omen&s=c24&d=asc&item=Omen+of+Light");
  const back = app(`JSON.stringify(stateFromHash("#${h}", ["Main", "HC Main"]))`);
  assert.deepEqual(JSON.parse(back), { league: "HC Main", window: 168, currency: "div", colour: "demand", view: "table",
    zoom: "Currency", search: "omen", sort: { key: "c24", dir: 1 }, item: "Omen of Light" });
  // The sort only goes in the link in table view, and its direction only when it isn't the usual one.
  assert.equal(app(`hashFromState(Object.assign(${base}, { sort: { key: "c24", dir: -1 } }), null)`), "");
  assert.equal(app(`hashFromState(Object.assign(${base}, { view: "table", sort: { key: "name", dir: 1 } }), null)`), "v=table&s=name");
});

test("links: bad or unknown values are ignored", () => {
  const out = JSON.parse(app(`JSON.stringify(stateFromHash("#lg=Nope&w=5&cur=gold&col=x&v=grid&s=hack&d=asc&foo=1", ["Main"]))`));
  assert.deepEqual(out, {});
  assert.deepEqual(JSON.parse(app(`JSON.stringify(stateFromHash("", ["Main"]))`)), {});
});

test("table sorting: both directions, missing values always last", () => {
  const rows = `[{ id: "a", v: 3 }, { id: "b", v: null }, { id: "c", v: 10 }, { id: "d", v: NaN }, { id: "e", v: -1 }]`;
  assert.equal(app(`sortRows(${rows}, (r) => r.v, -1).map((r) => r.id).join("")`), "caebd");
  assert.equal(app(`sortRows(${rows}, (r) => r.v, 1).map((r) => r.id).join("")`), "eacbd");
  assert.equal(app(`sortRows([{ n: "b" }, { n: "a" }, { n: "c" }], (r) => r.n, 1).map((r) => r.n).join("")`), "abc");
  assert.equal(app(`defaultDir("name")`), 1);
  assert.equal(app(`defaultDir("vol")`), -1);
});
