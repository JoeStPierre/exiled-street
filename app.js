// Exiled Street — renders data/market.json (built by fetch.py) as a treemap.
const EX = "Metadata/Items/Currency/CurrencyAddModToRare";
const DIV = "Metadata/Items/Currency/CurrencyModValues";
const HEADER = 20;            // category title strip height
const MIN_VOL = 20;           // ignore items with less than this much Ex traded in the window
const PER_CAT_MIN = 3;        // always show at least this many items per category
const NICE_SCALES = [2, 3, 5, 8, 10, 15, 20, 30, 50, 75, 100];
const CHAOS = "Metadata/Items/Currency/CurrencyRerollRare";
const THIN_DEPTH = 600;       // less than this much Ex listed (both sides) = thin, easy-to-move market

const state = {
  // mode: what price changes are measured against (always the market now).
  // currency: how prices/amounts are shown. colour: what the map colours show.
  data: null, league: null, window: 24, mode: "market", currency: "auto", colour: "market", topn: 150, size: "sqrt",
  adjust: true,   // detail view: price adjusted for market-wide moves
  search: "", zoom: null, focus: null, scale: 10,
  view: "map",                       // "map" or "table"
  sort: { key: "vol", dir: -1 },     // table sort: column key, 1 = ascending, -1 = descending
  watchOnly: false,                  // table: only starred items
};
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ squarify
// Bruls et al. squarified treemap. items: [{value,...}] sorted desc. Returns items with x,y,w,h.
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((s, d) => s + d.value, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  let rest = items.map((d) => ({ d, a: d.value * scale }));
  while (rest.length) {
    const short = Math.min(w, h);
    let row = [], best = Infinity;
    while (rest.length) {
      const cand = row.concat(rest[0]);
      const worst = worstRatio(cand, short);
      if (worst > best) break;
      best = worst; row = cand; rest = rest.slice(1);
    }
    const thick = row.reduce((s, r) => s + r.a, 0) / short;
    let off = 0;
    for (const r of row) {
      const len = r.a / thick;
      if (w >= h) out.push({ ...r.d, x, y: y + off, w: thick, h: len });
      else out.push({ ...r.d, x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
  }
  return out;
}
function worstRatio(row, short) {
  const s = row.reduce((t, r) => t + r.a, 0);
  let mx = 0, mn = Infinity;
  for (const r of row) { mx = Math.max(mx, r.a); mn = Math.min(mn, r.a); }
  return Math.max((short * short * mx) / (s * s), (s * s) / (short * short * mn));
}

// ------------------------------------------------------------------- metrics
function lastIndex(arr, from) {
  for (let i = from; i >= 0; i--) if (arr[i] != null) return i;
  return -1;
}
// Smoothing: how many hours to average at each end of the comparison.
function smoothHours() { return state.window >= 72 ? 6 : state.window >= 24 ? 3 : state.window >= 6 ? 2 : 1; }

// Hourly Ex price of the two reference currencies people price in: Divine and Chaos.
function baseRates() {
  const lg = state.data.leagues[state.league];
  if (!lg._chaos) lg._chaos = (lg.items.find((i) => i.id === CHAOS) || { p: [] }).p;
  return { div: lg.divine, ch: lg._chaos };
}
// Price of an item measured in a reference currency, from Ex prices: ex / rate.
const UNITS = {                    // mode -> [label, short unit, item id the unit itself is]
  ex: ["Exalted", "ex", EX],
  div: ["Divine", "div", DIV],
  ch: ["Chaos", "c", CHAOS],
};

// Median Ex price over the `k` most recent hours with trades, ending at `end` (looks back at
// most k+3 hours). A median, so one hour with a stray mispriced trade can't move it.
// Also returns the Divine and Chaos rates in those same hours.
function avgAt(it, B, end, k) {
  const ps = [], ds = [], cs = [];
  for (let i = end; i >= 0 && i > end - k - 3 && ps.length < k; i--) {
    if (it.p[i] == null || !it.v[i]) continue;
    ps.push(it.p[i]);
    if (B.div[i]) ds.push(B.div[i]);
    if (B.ch[i]) cs.push(B.ch[i]);
  }
  if (!ps.length) return null;
  return { ex: median(ps), div: ds.length ? median(ds) : null, ch: cs.length ? median(cs) : null };
}
// Price at the start of a window; if the item wasn't trading yet (e.g. the league is younger
// than the window), fall back to its first k traded hours.
function thenAt(it, B, end, k) {
  const r = avgAt(it, B, end, k);
  if (r) return r;
  let first = -1;
  for (let i = 0; i < it.p.length; i++) if (it.p[i] != null && it.v[i]) { first = i; break; }
  if (first < 0 || first <= end) return null;
  return avgAt(it, B, Math.min(it.p.length - 1, first + 2 * k), k);
}
// Change in a reference currency ("div" or "ch") between two avgAt results.
function relChange(now, then, unit) {
  return now && then && now[unit] && then[unit] ? (now.ex / now[unit]) / (then.ex / then[unit]) - 1 : null;
}
function median(a) {
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function weightedMedian(pairs) {           // pairs: [value, weight]
  const s = pairs.filter((p) => isFinite(p[0]) && p[1] > 0).sort((a, b) => a[0] - b[0]);
  const total = s.reduce((t, p) => t + p[1], 0);
  let acc = 0;
  for (const [v, w] of s) { acc += w; if (acc >= total / 2) return v; }
  return 0;
}

// Current value of a rate series (3h median, like item prices) and its change over W hours
// using the same k-hour medians as the map, so trackers and tiles agree.
function rateStat(series, n, W, k) {
  const at = (end, m) => {
    const xs = [];
    for (let i = end; i >= 0 && xs.length < m && i > end - m - 3; i--) if (series[i]) xs.push(series[i]);
    return xs.length ? median(xs) : null;
  };
  const first = series.findIndex((x) => x);
  const a = at(n - 1, k), b = at(Math.max(n - 1 - W, first + k - 1), k);
  return { now: at(n - 1, 3), ch: a && b ? a / b - 1 : null };
}

// All per-item numbers for the current league/window. Mode-independent.
function computeAll() {
  const lg = state.data.leagues[state.league];
  const n = state.data.hours.length;
  const B = baseRates();
  const k = smoothHours();
  const W = Math.min(state.window, n - k);
  const divNow = B.div[lastIndex(B.div, n - 1)], chNow = B.ch[lastIndex(B.ch, n - 1)];
  state.divNow = divNow; state.chNow = chNow;
  state.leagueHours = (() => { const f = B.div.findIndex((x) => x); return f >= 0 ? n - f : 0; })();
  const rows = [];
  for (const it of lg.items) {
    const iNow = lastIndex(it.p, n - 1);
    if (iNow < n - 4) continue;                       // nothing traded in the last 3 hours
    let vol = 0;
    for (let i = n - W; i < n; i++) vol += it.v[i] || 0;
    if (vol < MIN_VOL) continue;
    const now = avgAt(it, B, n - 1, k);
    const then = thenAt(it, B, n - 1 - W, k);
    const robust = avgAt(it, B, n - 1, 3);           // displayed price: always a 3h median
    const exNow = it.id === EX ? 1 : robust && robust.ex;
    const chEx = now && then ? now.ex / then.ex - 1 : null;
    const chDiv = relChange(now, then, "div");
    const chCh = relChange(now, then, "ch");
    // Unusual activity: recent hourly volume vs the item's average hourly volume before that.
    const recentH = Math.min(3, n), baseH = n - recentH;
    let recent = 0, base = 0;
    for (let i = 0; i < n; i++) (i >= baseH ? (recent += it.v[i] || 0) : (base += it.v[i] || 0));
    const spike = base > 0 ? (recent / recentH) / (base / baseH) : null;
    // Market depth: Ex value listed on both sides, median of the last 3 hours.
    const dep = [];
    for (let i = n - 1; i >= n - 3 && i >= 0; i--) if (it.ds && it.p[i] != null) dep.push((it.ds[i] || 0) + (it.db[i] || 0));
    const depth = dep.length ? median(dep) : null;
    const thin = depth != null && depth < THIN_DEPTH && ![EX, DIV, CHAOS].includes(it.id);
    rows.push({ ...it, vol, exNow, divNow, chNow, chEx, chDiv, chCh, spike, recentVol: recent, depth, thin });
  }
  // Demand: share of open orders (by value) on the buying side, as 3h medians now and at the
  // start of the window; and the value listed for sale, now vs then.
  for (const r of rows) {
    if (r.id === EX || !r.ds) continue;
    const sh = r.p.map((x, i) => { const a = r.ds[i] || 0, b = r.db[i] || 0; return x != null && a + b > 0 ? b / (a + b) : null; });
    const fs = r.p.map((x, i) => (x != null ? r.ds[i] || 0 : null));
    const at = (arr, end) => {
      const xs = [];
      for (let i = end; i >= 0 && i > end - 6 && xs.length < 3; i--) if (arr[i] != null) xs.push(arr[i]);
      return xs.length ? median(xs) : null;
    };
    const first = sh.findIndex((x) => x != null);
    const thenEnd = Math.max(n - 1 - W, first + 2);
    r.share = sh;
    r.bsNow = at(sh, n - 1);
    r.bsThen = first >= 0 && thenEnd < n - 1 ? at(sh, thenEnd) : null;
    r.dBs = r.bsNow != null && r.bsThen != null ? r.bsNow - r.bsThen : null;
    r.dem = r.bsNow != null ? (r.bsNow - 0.5) * 200 : null;      // -100 (all sellers) .. +100 (all buyers)
    r.fsNow = at(fs, n - 1);
    r.fsThen = first >= 0 && thenEnd < n - 1 ? at(fs, thenEnd) : null;
    r.fsCh = r.fsNow != null && r.fsThen > 0 ? r.fsNow / r.fsThen - 1 : null;
  }
  // Market index: how the typical item's Ex price moved, hour by hour (Exalted excluded).
  state.index = marketIndex(rows, n);
  const mkt = indexChange(n, W, k);
  for (const r of rows) r.chMkt = r.chEx != null && mkt != null ? (1 + r.chEx) / (1 + mkt) - 1 : null;
  state.rowsById = new Map(rows.map((r) => [r.id, r]));
  const firstD = B.div.findIndex((x) => x);
  const divInChS = B.div.map((d, i) => (d && B.ch[i] ? d / B.ch[i] : null));
  // Trackers read the Divine / Chaos items' own numbers, so they always match their tiles.
  const dRow = state.rowsById.get(DIV), cRow = state.rowsById.get(CHAOS);
  const div = dRow ? { now: dRow.exNow, ch: dRow.chEx } : rateStat(B.div, n, W, k);
  const chaos = cRow ? { now: cRow.exNow, ch: cRow.chEx } : rateStat(B.ch, n, W, k);
  const divInCh = dRow && cRow ? { now: dRow.exNow / cRow.exNow, ch: dRow.chCh } : rateStat(divInChS, n, W, k);
  return { rows, mkt, div, chaos, divInCh,
           leagueHours: firstD >= 0 ? n - firstD : 0 };
}

// Hourly market price level (in Ex): for each hour, the weighted median of every liquid item's
// price relative to its own median over the whole history. Normalised so the latest hour = 1.
function marketIndex(rows, n) {
  const refs = rows.filter((r) => r.id !== EX).map((r) => {
    const ps = r.p.filter((x) => x != null);
    return { r, ref: median(ps), w: Math.sqrt(r.vol) };
  }).filter((x) => x.ref > 0);
  const idx = [];
  for (let i = 0; i < n; i++) {
    const pairs = refs.filter((x) => x.r.p[i] != null && x.r.v[i]).map((x) => [x.r.p[i] / x.ref, x.w]);
    idx.push(pairs.length >= 20 ? weightedMedian(pairs) : idx[i - 1] ?? null);
  }
  const lastIdx = idx[lastIndex(idx, n - 1)];
  return idx.map((x) => (x && lastIdx ? x / lastIdx : null));
}

// Change of the market index over W hours, comparing k-hour medians at each end.
function indexChange(n, W, k) {
  const at = (end) => {
    const xs = [];
    for (let i = end; i > end - k && i >= 0; i--) if (state.index[i]) xs.push(state.index[i]);
    return xs.length ? median(xs) : null;
  };
  const first = state.index.findIndex((x) => x);
  const a = at(n - 1), b = at(Math.max(n - 1 - W, first + k - 1));
  return a && b ? a / b - 1 : null;
}

// Change of one item over W hours in a given mode (used by the detail view).
function changeFor(r, W, mode) {
  const n = r.p.length, B = baseRates();
  const k = W >= 72 ? 6 : W >= 24 ? 3 : W >= 6 ? 2 : 1;
  W = Math.min(W, n - k);
  const ex = r.id === EX ? { p: r.p.map(() => 1), v: r.v } : r;
  const now = avgAt(ex, B, n - 1, k), then = thenAt(ex, B, n - 1 - W, k);
  if (!now || !then) return null;
  if (mode === "div" || mode === "ch") return relChange(now, then, mode);
  const chEx = now.ex / then.ex - 1;
  if (mode === "ex") return chEx;
  const m = indexChange(n, W, k);
  return m == null ? null : (1 + chEx) / (1 + m) - 1;
}

// The price series the chart shows, matching the Compare-to mode.
function seriesFor(r, mode = state.mode) {
  const B = baseRates();
  // Exalted has no trades against itself: its Ex price is 1 every hour.
  const p = r.id === EX ? r.p.map(() => 1) : r.p;
  if (mode === "div" || mode === "ch") {
    const rate = B[mode];
    return { unit: UNITS[mode][1], s: p.map((x, i) => (x != null && rate[i] ? x / rate[i] : null)) };
  }
  if (mode === "market") {
    return { unit: "ex*", s: p.map((x, i) => (x != null && state.index[i] ? x / state.index[i] : null)) };
  }
  return { unit: "ex", s: r.p };
}

// What the map colours show for an item: % change, or demand (-100 sellers .. +100 buyers).
function changeOf(r) {
  if (state.colour === "demand") return r.dem == null ? null : r.dem;
  const c = { ex: r.chEx, div: r.chDiv, ch: r.chCh, market: r.chMkt }[state.mode];
  return c == null ? null : c * 100;
}
function sizeOf(r) {
  if (state.size === "eq") return 1;
  if (state.size === "vol") return r.vol;
  return Math.sqrt(r.vol);
}

// Top-N by volume (at least PER_CAT_MIN per category); the rest fold into one tile per category.
function selectVisible(rows) {
  const excluded = UNITS[state.mode] ? UNITS[state.mode][2] : null;
  rows = rows.filter((r) => r.id !== excluded);
  const sorted = [...rows].sort((a, b) => b.vol - a.vol);
  const keep = new Set(sorted.slice(0, state.topn).map((r) => r.id));
  const perCat = {};
  for (const r of sorted) {
    perCat[r.cat] = (perCat[r.cat] || 0) + 1;
    if (perCat[r.cat] <= PER_CAT_MIN) keep.add(r.id);
  }
  return { shown: rows.filter((r) => keep.has(r.id)), hidden: rows.filter((r) => !keep.has(r.id)) };
}

// --------------------------------------------------------------------- color
function lerp(a, b, t) { return a.map((v, i) => Math.round(v + (b[i] - v) * t)); }
function colorFor(ch) {
  const neutral = [62, 66, 80], red = [232, 45, 52], green = [36, 190, 82];
  if (ch == null || !isFinite(ch)) return "rgb(48,51,62)";
  const t = Math.min(1, Math.abs(ch) / state.scale);
  return `rgb(${lerp(neutral, ch < 0 ? red : green, Math.pow(t, 0.8))})`;
}
// Full colour at the 90th percentile move of what is on screen, rounded to a nice number.
function fitScale(rows) {
  const a = rows.map((r) => Math.abs(changeOf(r))).filter(isFinite).sort((x, y) => x - y);
  const p90 = a.length ? a[Math.floor(a.length * 0.9)] : 10;
  return NICE_SCALES.find((s) => s >= p90) || NICE_SCALES[NICE_SCALES.length - 1];
}

// -------------------------------------------------------------------- render
function render() {
  writeHash();
  const map = $("map");
  map.innerHTML = "";
  const all = computeAll();
  if (state.zoom && !all.rows.some((r) => r.cat === state.zoom)) state.zoom = null;   // e.g. from an old link
  const tableView = state.view === "table";
  map.hidden = tableView;
  $("table").hidden = !tableView;
  // The line under the header only shows when zoomed, searching, or with a note about short league data.
  const early = state.colour !== "demand" && all.leagueHours && state.window > all.leagueHours - 2;
  $("crumb").hidden = !(state.zoom || state.search.trim() || early);
  // Categories switched off in the Categories menu are left out of the map, sidebar and search.
  const offCats = prefs.hiddenCats || {};
  if (state.zoom && offCats[state.zoom]) state.zoom = null;
  const allRows = all.rows;
  const viewAll = { ...all, rows: allRows.filter((r) => !offCats[r.cat]) };
  const catOff = Object.keys(offCats).filter((c) => offCats[c] && allRows.some((r) => r.cat === c));
  $("crumb").hidden = !(state.zoom || state.search.trim() || early || catOff.length);
  updateCatButton(catOff.length);
  const W = map.clientWidth, H = map.clientHeight;
  const { shown, hidden } = selectVisible(viewAll.rows);
  const unitId = UNITS[state.mode] ? UNITS[state.mode][2] : null;
  // Search filters the map: every word must appear in the item's name or category.
  const q = state.search.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;
  const matches = (r) => terms.every((t) => (r.name + " " + r.cat).toLowerCase().includes(t));
  let visible;
  if (searching) visible = viewAll.rows.filter((r) => r.id !== unitId && matches(r) && (!state.zoom || r.cat === state.zoom));
  else if (state.zoom) visible = viewAll.rows.filter((r) => r.cat === state.zoom && r.id !== unitId);
  else visible = shown;
  const hiddenMatches = searching ? allRows.filter((r) => offCats[r.cat] && r.id !== unitId && matches(r)).length : 0;
  state.matches = searching ? [...visible].sort((a, b) => b.vol - a.vol) : null;
  state.scale = fitScale(visible);

  // Table view: every item (not just the top N), with the same category / search / zoom filters.
  if (tableView) {
    let rows = viewAll.rows.filter((r) => (!searching || matches(r)) && (!state.zoom || r.cat === state.zoom));
    if (searching) state.matches = [...rows].sort((a, b) => b.vol - a.vol);
    renderTable(rows);
    setCrumb(all, rows, searching, catOff, hiddenMatches);
    buildLegend();
    renderSide(viewAll, shown);
    return;
  }

  const byCat = new Map();
  for (const r of visible) {
    if (!byCat.has(r.cat)) byCat.set(r.cat, []);
    byCat.get(r.cat).push({ ...r, value: sizeOf(r) });
  }
  if (!state.zoom && !searching) {
    const folded = new Map();
    for (const r of hidden) {
      if (!folded.has(r.cat)) folded.set(r.cat, []);
      folded.get(r.cat).push(r);
    }
    for (const [cat, list] of folded) {
      if (!byCat.has(cat)) continue;
      const ch = catChange(list);
      byCat.get(cat).push({
        other: true, id: "other:" + cat, cat, name: `+${list.length} more`, items: list,
        vol: list.reduce((s, r) => s + r.vol, 0), avgChange: ch,
      });
      // Size it as one combined item, so a long tail of tiny markets stays small.
      const o = byCat.get(cat)[byCat.get(cat).length - 1];
      o.value = sizeOf(o);
    }
  }
  if (!byCat.size) {
    map.innerHTML = searching
      ? `<div id="status">No traded items match “${esc(state.search.trim())}”${state.zoom ? ` in ${esc(state.zoom)}` : ""}.</div>`
      : catOff.length && !viewAll.rows.length ? `<div id="status">Every category is switched off. Use <b>Categories</b> in the header to show some.</div>`
      : `<div id="status">No items traded enough in this window.</div>`;
    setCrumb(all, visible, searching, catOff, hiddenMatches);
    renderSide(viewAll, shown);
    return;
  }
  const groups = [...byCat].map(([cat, items]) => {
    items.sort((a, b) => b.value - a.value);
    return { cat, items, value: items.reduce((s, r) => s + r.value, 0) };
  }).sort((a, b) => b.value - a.value);

  const frag = document.createDocumentFragment();
  for (const g of squarify(groups, 0, 0, W, H)) {
    const gEl = document.createElement("div");
    gEl.className = "group";
    Object.assign(gEl.style, { left: g.x + "px", top: g.y + "px", width: g.w + "px", height: g.h + "px" });
    const showTitle = g.h > 40 && g.w > 50;
    if (showTitle) {
      const c = catChange(all.rows.filter((r) => r.cat === g.cat));
      const t = document.createElement("div");
      t.className = "gtitle";
      t.innerHTML = `${esc(g.cat)}<span class="gch ${c > 0 ? "up" : c < 0 ? "down" : ""}">${fmtMetric(c)}</span>`;
      t.title = state.zoom ? "Back to all categories" : `Show every ${g.cat} item`;
      t.onclick = () => { state.zoom = state.zoom ? null : g.cat; state.focus = null; render(); };
      gEl.appendChild(t);
    }
    const top = showTitle ? HEADER : 0;
    for (const r of squarify(g.items, 1, top, g.w - 2, g.h - top - 1)) gEl.appendChild(tileEl(r));
    frag.appendChild(gEl);
  }
  map.appendChild(frag);
  setCrumb(all, visible, searching, catOff, hiddenMatches);
  buildLegend();
  renderSide(viewAll, shown);
}

function setCrumb(all, visible, searching, catOff = [], hiddenMatches = 0) {
  const parts = [];
  if (state.zoom) parts.push(`<a id="back">← All categories</a> &nbsp;/&nbsp; ${esc(state.zoom)}`);
  if (searching) {
    parts.push(`<b>${visible.length}</b> item${visible.length === 1 ? "" : "s"} match “${esc(state.search.trim())}”
      ${hiddenMatches ? ` <span class="muted">(${hiddenMatches} more in hidden categories)</span>` : ""}
      &nbsp;<a id="clearq">Clear search</a>${visible.length ? " &nbsp;·&nbsp; Enter opens the top match" : ""}`);
  } else if (state.zoom) {
    parts.push(`all ${visible.length} items`);
  }
  if (state.colour !== "demand" && all.leagueHours && state.window > all.leagueHours - 2)
    parts.push(`<b style="color:var(--accent)">This league's data only goes back ${fmtAge(all.leagueHours)}, so changes are since each item's first trades.</b>`);
  if (catOff.length) {
    const names = catOff.length <= 3 ? catOff.join(", ") : catOff.slice(0, 3).join(", ") + ` +${catOff.length - 3} more`;
    parts.push(`<span class="catoff">◐ Hiding ${catOff.length} categor${catOff.length === 1 ? "y" : "ies"}: ${esc(names)}</span> &nbsp;<a id="showallcats">Show all</a>`);
  }
  $("crumb").innerHTML = parts.join(" &nbsp;·&nbsp; ");
  if (catOff.length) $("showallcats").onclick = () => { prefs.hiddenCats = {}; savePrefs(); buildCatMenu(); render(); };
  if (state.zoom) $("back").onclick = () => { state.zoom = null; state.focus = null; render(); };
  if (searching) $("clearq").onclick = clearSearch;
}

function clearSearch() {
  state.search = "";
  $("search").value = "";
  render();
}

// Typical move of a group: volume-weighted median, so one outlier can't drag it.
function catChange(rows) {
  const pairs = rows
    .filter((r) => changeOf(r) != null && ![EX, DIV, CHAOS].includes(r.id))
    .map((r) => [changeOf(r), Math.sqrt(r.vol)]);
  return pairs.length ? weightedMedian(pairs) : null;
}

// Pick the largest font (≤ 24px) at which the name fits the tile, wrapping onto up to 3 lines.
// Pick the largest font (≤ 24px) at which the name fits the tile with some breathing room,
// wrapping onto up to 4 lines. `top` reserves space for a corner badge.
function fitName(name, w, h, withChange, top = 0, chLen = 0) {
  const words = name.split(/\s+/);
  const longest = Math.max(...words.map((x) => x.length));
  const padX = Math.min(10, Math.max(4, w * 0.06));          // side margins grow with the tile
  const padY = Math.min(10, Math.max(4, h * 0.06));
  const avail = w - padX * 2;
  for (let fs = 24; fs >= 8; fs--) {
    const cw = fs * 0.64;                       // average bold glyph width (generous, so names never touch the edge)
    if (longest * cw > avail) continue;
    if (withChange && chLen * fs * 0.8 * 0.62 > avail) continue;   // the change line must fit too
    let lines = 1, cur = 0;
    for (const word of words) {
      const len = word.length * cw;
      if (cur && cur + cw + len > avail) { lines++; cur = len; } else cur += (cur ? cw : 0) + len;
    }
    if (lines > 4) continue;
    const need = lines * fs * 1.15 + (withChange ? fs * 0.8 * 1.2 + 4 : 0) + padY * 2 + top;
    if (need <= h) return fs;
  }
  return 0;
}

// How many lines a name wraps onto at a given font size (same rule as fitName).
function nameLines(name, w, fs) {
  const avail = w - Math.min(10, Math.max(4, w * 0.06)) * 2, cw = fs * 0.64;
  let lines = 1, cur = 0;
  for (const word of name.split(/\s+/)) {
    const len = word.length * cw;
    if (cur && cur + cw + len > avail) { lines++; cur = len; } else cur += (cur ? cw : 0) + len;
  }
  return lines;
}

// When the full name can't fit, tiles still show text, never only an icon:
// a shortened name ("Seraph's…") with the change under it if there's room, else just the change.
function tileFallback(el, r, ch) {
  const padX = Math.min(10, Math.max(3, r.w * 0.06)), avail = r.w - padX * 2;
  const add = (cls, text, f) => {
    const d = document.createElement("div");
    d.className = cls; d.style.fontSize = f + "px"; d.textContent = text;
    // One line; the browser cuts it with "…" exactly at the tile's edge.
    if (cls === "nm") Object.assign(d.style, { padding: `0 ${padX}px`, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "100%" });
    el.appendChild(d);
  };
  const metric = fmtMetric(ch);
  if (r.other) {                                   // small "+N more" tile: "+N"
    const label = "+" + r.items.length;
    const f = Math.max(8, Math.min(13, r.h * 0.55, avail / (label.length * 0.62)));
    if (f * label.length * 0.62 <= r.w - 2) add("nm", label, f);
    return;
  }
  // Shrink the font (down to 8px) so a useful part of the name fits; fewer than ~6 letters says nothing.
  const f = Math.max(8, Math.min(12, r.h * 0.4, avail / (6 * 0.66)));
  const chars = Math.floor(avail / (f * 0.66));
  if (chars >= 6 && r.h >= f * 1.2 + 4) {
    add("nm", r.name, f);
    const cf = Math.max(8, Math.min(f * 0.9, (r.w - 4) / (metric.length * 0.62)));
    if (r.h >= f * 1.2 + cf * 1.2 + 8 && metric.length * cf * 0.62 <= r.w - 4) add("ch", metric, cf);
    return;
  }
  // Change only: compact form for narrow tiles ("+7%" instead of "+7.1%", "69%" instead of "69% buyers").
  const short = metric.replace(" buyers", "").replace(/(\d+)\.\d+/, "$1");
  const cf = Math.max(8, Math.min(12, r.h * 0.5, (r.w - 2) / (short.length * 0.62)));
  if (short.length * cf * 0.62 <= r.w - 1 && r.h >= cf * 1.5) add("ch", short, cf);
}

function tileEl(r) {
  const el = document.createElement("div");
  el.className = "tile" + (r.other ? " other" : "") + (r.thin && r.w > 44 && r.h > 30 ? " thin" : "");
  el.dataset.id = r.id;
  if (state.focus === r.id) el.classList.add("hit");
  const ch = r.other ? r.avgChange : changeOf(r);
  Object.assign(el.style, {
    left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px", background: colorFor(ch),
  });
  // Leave room for the corner "thin" tag so it doesn't touch the name.
  const badge = r.thin && r.w > 44 && r.h > 30;
  const top = badge ? 14 : 0;
  const chLen = fmtMetric(ch).length;
  let fs = fitName(r.name, r.w, r.h, true, top, chLen);
  let withChange = fs > 0;
  // Big tiles also show the price under the %, if there's room for one more line.
  let withPrice = false;
  if (!r.other && withChange && r.w >= 70 && r.h >= 64) {
    const fs2 = fitName(r.name, r.w, r.h - 20, true, top, chLen);
    if (fs2) { fs = fs2; withPrice = true; }
  }
  if (!fs) fs = fitName(r.name, r.w, r.h, false, top);
  if (badge && fs) el.style.paddingTop = top + "px";
  // Room left for the icon once the name, change and price (with their margins) are placed.
  const textH = fs ? nameLines(r.name, r.w, fs) * fs * 1.15 + (withChange ? fs * 0.8 * 1.2 + 4 : 0) + (withPrice ? 20 : 0) : 0;
  const iconRoom = r.h - top - textH - Math.min(10, Math.max(4, r.h * 0.06)) * 2 - 6;
  // Only Currency tiles get an icon; other categories are text only.
  if (r.cat === "Currency" && r.icon && fs && Math.min(r.w, iconRoom) >= 30) {
    const img = document.createElement("img");
    const size = Math.min(64, r.w * 0.45, iconRoom * 0.5);
    img.src = r.icon; img.alt = ""; img.loading = "lazy";
    img.style.width = img.style.height = size + "px";
    img.onerror = () => img.remove();
    el.appendChild(img);
  }
  if (!fs && Math.min(r.w, r.h) >= 10) tileFallback(el, r, ch);
  if (fs) {
    const nm = document.createElement("div");
    nm.className = "nm";
    nm.style.fontSize = fs + "px";
    nm.style.padding = `0 ${Math.min(10, Math.max(4, r.w * 0.06))}px`;   // same side margins fitName used
    nm.textContent = r.name;
    el.appendChild(nm);
    if (withChange) {
      const c = document.createElement("div");
      c.className = "ch";
      c.style.fontSize = Math.max(9, fs * 0.8) + "px";
      c.textContent = fmtMetric(ch);
      el.appendChild(c);
    }
    if (withPrice) {
      const pr = document.createElement("div");
      pr.className = "pr";
      pr.textContent = fmtPrice(r);
      el.appendChild(pr);
    }
  }
  if (!r.other && isWatched(r.id) && r.w >= 22 && r.h >= 18) {
    const s = document.createElement("span");
    s.className = "wmark"; s.textContent = "★"; s.title = "On your watchlist";
    el.appendChild(s);
  }
  if (r.other) {
    el.onclick = () => { state.zoom = r.cat; state.focus = null; render(); };
    el.title = `${r.items.length} less-traded ${r.cat} items. Click to show them all.`;
  } else {
    el.onmousemove = (e) => showTip(e, r);
    el.onmouseleave = hideTip;
    el.onclick = (e) => {
      hideTip();
      if (e.ctrlKey || e.metaKey) window.open(poe2dbUrl(r.name), "_blank", "noopener");
      else openDetail(r.id);
    };
    el.onauxclick = (e) => { if (e.button === 1) window.open(poe2dbUrl(r.name), "_blank", "noopener"); };
  }
  return el;
}

// ----------------------------------------------------------------- watchlist
// Starred items, saved in this browser (prefs.watch = { itemId: 1 }).
function isWatched(id) { return !!(prefs.watch && prefs.watch[id]); }
function toggleWatch(id) {
  prefs.watch = prefs.watch || {};
  if (prefs.watch[id]) delete prefs.watch[id]; else prefs.watch[id] = 1;
  savePrefs();
  render();
  if (state.detail) renderDetail();
}

// --------------------------------------------------------------------- table
// [key, header, tooltip, value used for sorting]
const TCOLS = [
  ["watch", "☆", "Your watchlist. Click a star to add or remove an item.", (r) => (isWatched(r.id) ? 1 : 0)],
  ["name", "Item", "", (r) => r.name.toLowerCase()],
  ["price", "Price", "Current price (median of the last 3 hours).", (r) => r.exNow],
  ["c1", "1h", "Price change vs market over the last hour.", (r) => tableChange(r, 1)],
  ["c24", "24h", "Price change vs market over the last 24 hours.", (r) => tableChange(r, 24)],
  ["c168", "7d", "Price change vs market over the last 7 days.", (r) => tableChange(r, 168)],
  ["vol", "Traded", "Value traded over the chosen time span (Change over).", (r) => r.vol],
  ["spike", "Activity", "Trading in the last 3 hours vs an average hour before that.", (r) => r.spike],
  ["depth", "Listed", "Value of all open orders right now (both sides).", (r) => (r.id === EX ? null : r.depth)],
  ["buyers", "Buyers", "Share of open orders (by value) from buyers.", (r) => buyShare(r)],
  ["stab", "Stability", "How much the price bounced hour to hour over 24h.", (r) => { const st = stability(r); return st ? st.move : null; }],
];
const SORT_KEYS = TCOLS.map((c) => c[0]);
function defaultDir(key) { return key === "name" ? 1 : -1; }
// Change vs market over W hours, cached on the row for this render.
function tableChange(r, W) {
  r._tc = r._tc || {};
  if (!(W in r._tc)) r._tc[W] = changeFor(r, W, "market");
  return r._tc[W];
}
// Sort rows by a value; missing values always go last, whatever the direction.
function sortRows(rows, valueOf, dir) {
  const missing = (x) => x == null || (typeof x === "number" && !isFinite(x));
  return rows.map((r) => [r, valueOf(r)]).sort((a, b) => {
    const ma = missing(a[1]), mb = missing(b[1]);
    if (ma || mb) return ma === mb ? 0 : ma ? 1 : -1;
    return (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) * dir;
  }).map((x) => x[0]);
}
function renderTable(rows) {
  const nWatched = rows.filter((r) => isWatched(r.id)).length;
  if (state.watchOnly) rows = rows.filter((r) => isWatched(r.id));
  const col = TCOLS.find((c) => c[0] === state.sort.key) || TCOLS[6];
  rows = sortRows(rows, col[3], state.sort.dir);
  const pctCell = (k, v) => `<td class="c-${k} ${cls(v)}">${v == null ? "–" : fmtPct(v * 100)}</td>`;
  const body = rows.map((r) => {
    const on = isWatched(r.id), bs = buyShare(r), st = stability(r);
    return `<tr data-id="${esc(r.id)}">
      <td class="c-watch"><button class="wstar${on ? " on" : ""}" data-w="${esc(r.id)}" aria-pressed="${on}" title="${on ? "Stop watching" : "Watch"}">${on ? "★" : "☆"}</button></td>
      <td class="c-name"><div class="tname">${iconHtml(r, 22)}<div><b>${esc(r.name)}</b>${r.thin ? ` <span class="tag" title="${esc(HELP.thin)}">thin</span>` : ""}<small>${esc(r.cat)}</small></div></div></td>
      <td class="c-price">${fmtPrice(r)}</td>
      ${pctCell("c1", tableChange(r, 1))}${pctCell("c24", tableChange(r, 24))}${pctCell("c168", tableChange(r, 168))}
      <td class="c-vol">${fmtEx(r.vol)}</td>
      <td class="c-spike">${r.spike != null ? r.spike.toFixed(1) + "×" : "–"}</td>
      <td class="c-depth">${r.id === EX || r.depth == null ? "–" : fmtEx(r.depth)}</td>
      <td class="c-buyers ${bs == null ? "" : bs > 0.55 ? "up" : bs < 0.45 ? "down" : ""}">${bs == null ? "–" : Math.round(bs * 100) + "%"}</td>
      <td class="c-stab">${st ? st.word : "–"}</td></tr>`;
  }).join("");
  const head = TCOLS.map(([k, label, tip]) => {
    const sorted = k === state.sort.key;
    const arrow = sorted ? (state.sort.dir === 1 ? " ▲" : " ▼") : "";
    const text = k === "vol" ? `${label} ${winLabel()}` : label;
    return `<th class="c-${k}${sorted ? " sorted" : ""}" data-k="${k}" title="${esc(tip ? tip + " Click to sort." : "Click to sort.")}"
      aria-sort="${sorted ? (state.sort.dir === 1 ? "ascending" : "descending") : "none"}">${text}${arrow}</th>`;
  }).join("");
  $("table").innerHTML = `
    <div class="tbar">
      <span><b>${rows.length}</b> item${rows.length === 1 ? "" : "s"}</span>
      <label class="wonly"><input type="checkbox" id="watchonly" ${state.watchOnly ? "checked" : ""}> Watching only <span class="muted">(${nWatched})</span></label>
      <span class="thint">1h / 24h / 7d = change vs market · click a column to sort</span>
    </div>
    <div class="tscroll">${rows.length ? `<table class="mt ph-${state.window <= 6 ? "c1" : state.window <= 24 ? "c24" : "c168"}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty tempty">${state.watchOnly ? "No watched items here yet. Star ☆ items to add them." : "No items match."}</div>`}</div>`;
}
// One set of click handlers for the whole table (it's redrawn often).
function wireTable() {
  $("table").addEventListener("click", (e) => {
    const star = e.target.closest(".wstar");
    if (star) { e.stopPropagation(); toggleWatch(star.dataset.w); return; }
    const th = e.target.closest("th[data-k]");
    if (th) {
      const k = th.dataset.k;
      state.sort = k === state.sort.key ? { key: k, dir: -state.sort.dir } : { key: k, dir: defaultDir(k) };
      render();
      return;
    }
    const tr = e.target.closest("tr[data-id]");
    if (tr) openDetail(tr.dataset.id);
  });
  $("table").addEventListener("change", (e) => {
    if (e.target.id === "watchonly") { state.watchOnly = e.target.checked; render(); }
  });
}

// --------------------------------------------------------------------- links
// The address bar mirrors the view (#lg=…&w=168&v=table&item=Omen+of+Light), so a link
// opens exactly what you were looking at. Personal settings (hidden categories, folded
// sections, watchlist) stay out of links.
const WINDOWS = [1, 6, 24, 72, 168];
function hashFromState(st, itemName) {
  const p = new URLSearchParams();
  if (st.league && st.league !== st.defaultLeague) p.set("lg", st.league);
  if (st.window !== 24) p.set("w", st.window);
  if (st.currency !== "auto") p.set("cur", st.currency);
  if (st.colour !== "market") p.set("col", st.colour);
  if (st.view !== "map") p.set("v", st.view);
  if (st.zoom) p.set("z", st.zoom);
  if (st.search && st.search.trim()) p.set("q", st.search.trim());
  if (st.view === "table" && (st.sort.key !== "vol" || st.sort.dir !== -1)) {
    p.set("s", st.sort.key);
    if (st.sort.dir !== defaultDir(st.sort.key)) p.set("d", st.sort.dir === 1 ? "asc" : "desc");
  }
  if (itemName) p.set("item", itemName);
  return p.toString();
}
// Reads a hash back. Anything unknown or invalid is ignored, so old or edited links still open.
function stateFromHash(hash, leagues) {
  const p = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const out = {};
  const pick = (k, ok, conv = (x) => x) => { const v = p.get(k); if (v != null && ok.includes(conv(v))) return conv(v); };
  const lg = pick("lg", leagues); if (lg) out.league = lg;
  const w = pick("w", WINDOWS, Number); if (w) out.window = w;
  const cur = pick("cur", ["auto", "ex", "div", "ch"]); if (cur) out.currency = cur;
  const col = pick("col", ["market", "demand"]); if (col) out.colour = col;
  const v = pick("v", ["map", "table"]); if (v) out.view = v;
  if (p.get("z")) out.zoom = p.get("z");
  if (p.get("q")) out.search = p.get("q");
  const s = pick("s", SORT_KEYS);
  if (s) out.sort = { key: s, dir: p.get("d") === "asc" ? 1 : p.get("d") === "desc" ? -1 : defaultDir(s) };
  if (p.get("item")) out.item = p.get("item");
  return out;
}
let applyingHash = false, skipPop = false;
function writeHash(push = false) {
  if (!state.data || applyingHash) return;
  const row = state.detail && state.rowsById && state.rowsById.get(state.detail.id);
  const h = hashFromState(state, row ? row.name : null);
  const url = location.pathname + location.search + (h ? "#" + h : "");
  if (url === location.pathname + location.search + location.hash && !push) return;
  if (push) history.pushState({ detail: 1 }, "", url);
  else history.replaceState(history.state, "", url);
}
// Show whatever the address bar describes (on load, and on Back / Forward).
function applyHash() {
  const { item, ...rest } = stateFromHash(location.hash, Object.keys(state.data.leagues));
  const leagueBefore = state.league;
  applyingHash = true;
  Object.assign(state, { league: state.defaultLeague, window: 24, currency: "auto", colour: "market", view: "map",
                         zoom: null, search: "", sort: { key: "vol", dir: -1 }, focus: null }, rest);
  syncControls();
  render();
  if (state.league !== leagueBefore) buildCatMenu();
  applyingHash = false;
  const row = item && [...state.rowsById.values()].find((r) => r.name === item);
  if (row) openDetail(row.id, { push: false });
  else if (state.detail) { state.detail = null; $("detail").hidden = true; }
  writeHash();
}
// Make the header controls show the current state (after reading a link).
function syncControls() {
  const seg = (id, v) => $(id).querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === String(v)));
  seg("window", state.window); seg("cur", state.currency); seg("colour", state.colour); seg("view", state.view);
  $("search").value = state.search;
  $("league").value = state.league;
}
async function copyLink(btn) {
  const url = location.href;
  try { await navigator.clipboard.writeText(url); }
  catch {
    const t = document.createElement("textarea");
    t.value = url; document.body.appendChild(t); t.select();
    try { document.execCommand("copy"); } finally { t.remove(); }
  }
  btn.textContent = "Link copied ✓";
  setTimeout(() => { btn.textContent = "Copy link"; }, 1600);
}

// ------------------------------------------------------------------- sidebar
function renderSide(all, shown) {
  const side = $("side");
  const movers = shown.filter((r) => changeOf(r) != null && ![EX, DIV, CHAOS].includes(r.id));
  const rows = movers.filter((r) => !r.thin);       // thin markets are too easy to push around
  const thinHidden = movers.length - rows.length;
  const byCh = [...rows].sort((a, b) => changeOf(b) - changeOf(a));
  const gainers = byCh.slice(0, 8).filter((r) => changeOf(r) > 0);
  const losers = byCh.slice(-8).reverse().filter((r) => changeOf(r) < 0);
  const spikes = all.rows
    // Ignore one-off trades in dead markets: needs real recent volume and a real baseline.
    .filter((r) => r.spike >= 2.5 && r.recentVol >= 2500 && r.vol / state.window >= 50 && r.id !== EX)
    .sort((a, b) => b.spike - a.spike).slice(0, 8);
  const exVsMkt = -all.mkt / (1 + all.mkt);
  const choppy = all.rows
    .filter((r) => !r.thin && ![EX, DIV, CHAOS].includes(r.id) && r.v.slice(-24).reduce((a, x) => a + (x || 0), 0) >= 24 * 50)
    .filter((r) => { const st = stability(r); return st && st.word === "Choppy"; })
    .sort((a, b) => stability(b).move - stability(a).move).slice(0, 6);

  const cats = new Map();
  for (const r of all.rows) { if (!cats.has(r.cat)) cats.set(r.cat, []); cats.get(r.cat).push(r); }
  const catList = [...cats].map(([cat, list]) => ({ cat, c: catChange(list), top: catTop(list) }))
    .filter((x) => x.c != null).sort((a, b) => b.c - a.c);
  const maxC = Math.max(1, ...catList.map((x) => Math.abs(x.c)));

  const kpi = (label, value, ch) =>
    `<div class="kpi"><span>${label}</span><b>${value}</b>${ch != null ? `<i class="${cls(ch)}">${fmtPct(ch)}</i>` : ""}</div>`;
  const item = (r, right) => `
    <div class="row" data-id="${esc(r.id)}" data-cat="${esc(r.cat)}">
      ${iconHtml(r)}
      <div class="n">${esc(r.name)}${r.thin ? ` <span class="tag" title="${esc(HELP.thin)}">thin</span>` : ""}<small>${esc(r.cat)} · ${fmtPrice(r)}</small></div>
      <div class="v">${right}</div></div>`;
  const pct = (r) => `<span class="${cls(changeOf(r))}">${fmtPct(changeOf(r))}</span><small>${fmtEx(r.vol)}</small>`;
  const modeShort = { market: "vs market", ex: "in Ex", div: "in Div", ch: "in Chaos" }[state.mode];

  const kpis = `
    <h2>Market · ${winLabel()}</h2>
    <div class="kpis">
      ${kpi("Divine", fmtNum(all.div.now) + " ex", pct100(all.div.ch))}
      ${kpi("Chaos", fmtNum(all.chaos.now) + " ex", pct100(all.chaos.ch))}
      ${kpi("Divine in Chaos", fmtNum(all.divInCh.now) + " c", pct100(all.divInCh.ch))}
      ${kpi(`Exalted vs market ${info("How much the Exalted Orb gained or lost against the typical item. Market colours remove this move, so they show each item's own change.")}`, `<span class="${cls(exVsMkt)}">${fmtPct(exVsMkt * 100)}</span>`, null)}
    </div>`;
  const none = (t) => `<div class="empty">${t}</div>`;
  const catRows = catList.map((x) => {
      const w = (Math.abs(x.c) / maxC) * 50;
      return `<div class="catrow" data-zoom="${esc(x.cat)}">${iconHtml(x.top, 20)}<span>${esc(x.cat)}</span>
        <div class="bar"><i style="${x.c >= 0 ? `left:50%;width:${w}%;background:var(--up)` : `right:50%;width:${w}%;background:var(--down)`}"></i></div>
        <span class="v ${cls(x.c)}">${fmtPct(x.c)}</span></div>`;
    }).join("");
  const watch = section("watch", `Watching <small>${state.colour === "demand" ? "buyer share" : modeShort}</small>`, watchRows(item));
  side.innerHTML = state.colour === "demand" ? kpis + watch + demandSide(all, item) : kpis + watch +
    section("gainers", `Top gainers <small>${modeShort}</small>`, gainers.map((r) => item(r, pct(r))).join("") || none("None")) +
    section("losers", `Top losers <small>${modeShort}</small>`, (losers.map((r) => item(r, pct(r))).join("") || none("None")) +
      (thinHidden ? `<div class="empty" style="margin-top:4px">${thinHidden} thin markets left out (under ${THIN_DEPTH} ex listed).</div>` : "")) +
    section("spikes", `Volume spikes <small>last 3h vs usual</small>`,
      spikes.map((r) => item(r, `${r.spike.toFixed(1)}×<small>${fmtEx(r.recentVol)}</small>`)).join("") || none("Nothing unusual right now.")) +
    section("choppy", `Most choppy <small>last 24h</small> ${info("Liquid items whose price bounces back and forth the most from hour to hour. Timing your trade matters here: buying near the bottom of the band and selling near the top can pay off. Thin markets are left out.")}`,
      choppy.map((r) => { const st = stability(r); return item(r, `<span>${stabilityText(st).replace(" per hour", "")}</span><small>per hour</small>`); }).join("") || none("No choppy markets right now.")) +
    section("cats", `Categories <small>${modeShort}</small>`, catRows);

  side.querySelectorAll(".acch").forEach((hd) => {
    hd.onclick = (e) => {
      if (e.target.closest(".info")) return;
      const sec = hd.parentElement, k = sec.dataset.k;
      sec.classList.toggle("closed");
      if (sec.classList.contains("closed")) prefs.closed[k] = 1; else delete prefs.closed[k];
      savePrefs();
    };
  });
  side.querySelectorAll(".row").forEach((el) => {
    const tile = () => document.querySelector(`.tile[data-id="${CSS.escape(el.dataset.id)}"]`);
    el.onmouseenter = () => tile()?.classList.add("hit");
    el.onmouseleave = () => { if (state.focus !== el.dataset.id) tile()?.classList.remove("hit"); };
    el.onclick = () => openDetail(el.dataset.id);
  });
  side.querySelectorAll(".catrow").forEach((el) => {
    el.onclick = () => { state.zoom = el.dataset.zoom; state.focus = null; render(); };
  });
}

// Rows for the "Watching" sidebar section (starred items), or a hint on how to star some.
function watchRows(item) {
  const ids = Object.keys(prefs.watch || {});
  if (!ids.length) return `<div class="empty">Star ☆ an item in its detail view or in the table to follow it here.</div>`;
  const rows = ids.map((id) => state.rowsById.get(id)).filter(Boolean).sort((a, b) => b.vol - a.vol);
  const missing = ids.length - rows.length;
  return rows.map((r) => { const c = changeOf(r);
      return item(r, `<span class="${cls(c)}">${fmtMetric(c)}</span><small>${fmtEx(r.vol)}</small>`); }).join("") +
    (missing ? `<div class="empty">${missing} watched item${missing === 1 ? "" : "s"} not traded recently.</div>` : "");
}

// The icon for a category row: its most-traded item that has a real icon (else a drawn one).
function catTop(list) {
  const withIcon = list.filter((r) => r.icon);
  const pool = withIcon.length ? withIcon : list;
  return pool.reduce((a, b) => ((b.vol || 0) > (a.vol || 0) ? b : a), pool[0]);
}

// Sidebar for the Demand colouring: who wants what, and where demand and price disagree.
function demandSide(all, item) {
  const pool = all.rows.filter((r) => r.bsNow != null && !r.thin && ![EX, DIV, CHAOS].includes(r.id) && r.vol / state.window >= 20);
  const pctB = (x) => Math.round(x * 100) + "%";
  const W = winLabel();
  const list = (rows, right, empty) => rows.map((r) => item(r, right(r))).join("") || `<div class="empty">${empty}</div>`;
  const wanted = [...pool].sort((a, b) => b.bsNow - a.bsNow).slice(0, 6).filter((r) => r.bsNow > 0.55);
  const offered = [...pool].sort((a, b) => a.bsNow - b.bsNow).slice(0, 6).filter((r) => r.bsNow < 0.45);
  const building = pool.filter((r) => r.dBs != null && r.dBs >= 0.15).sort((a, b) => b.dBs - a.dBs).slice(0, 6);
  const upFlat = pool.filter((r) => r.dBs != null && r.dBs >= 0.1 && r.chMkt != null && Math.abs(r.chMkt) < 0.05)
    .sort((a, b) => b.dBs - a.dBs).slice(0, 6);
  const fading = pool.filter((r) => r.dBs != null && r.dBs <= -0.1 && r.chMkt != null && r.chMkt >= 0.1)
    .sort((a, b) => a.dBs - b.dBs).slice(0, 6);
  const drying = pool.filter((r) => r.fsCh != null && r.fsThen >= 300 && r.fsCh <= -0.4)
    .sort((a, b) => a.fsCh - b.fsCh).slice(0, 6);
  const cats = new Map();
  for (const r of all.rows) { if (!cats.has(r.cat)) cats.set(r.cat, []); cats.get(r.cat).push(r); }
  const catList = [...cats].map(([cat, l]) => ({ cat, c: catChange(l), top: catTop(l) })).filter((x) => x.c != null).sort((a, b) => b.c - a.c);
  const h2 = (t, sub, help) => `${t} <small>${sub}</small> ${info(help)}`;
  return section("d-wanted", h2("Most wanted", "buyers now", "Items whose open orders are mostly from buyers: people want them more than others are selling."),
      list(wanted, (r) => `<span class="up">${pctB(r.bsNow)}</span><small>buyers</small>`, "No item has a clear buyer majority.")) +
    section("d-offered", h2("Most offered", "sellers now", "Items whose open orders are mostly from sellers: supply is piling up."),
      list(offered, (r) => `<span class="down">${pctB(1 - r.bsNow)}</span><small>sellers</small>`, "No item has a clear seller majority.")) +
    section("d-building", h2("Pressure building", W, "Buyer share jumped over this time span. A sudden rise in buyers often comes before a price rise."),
      list(building, (r) => `<span class="up">${pctB(r.bsThen)} → ${pctB(r.bsNow)}</span><small>buyers</small>`, "No big jumps in buyers right now.")) +
    section("d-upflat", h2("Demand up, price flat", W, "More buyers than before, but the price hasn't moved yet (within ±5% vs market). A possible early buy signal."),
      list(upFlat, (r) => `<span class="up">+${Math.round(r.dBs * 100)} pts</span><small>price ${fmtPct(r.chMkt * 100)}</small>`, "Nothing right now.")) +
    section("d-fading", h2("Price up, demand fading", W, "The price rose at least 10% vs market, but buyers are leaving. The rise may be running out of steam."),
      list(fading, (r) => `<span class="down">${Math.round(r.dBs * 100)} pts</span><small>price ${fmtPct(r.chMkt * 100)}</small>`, "Nothing right now.")) +
    section("d-drying", h2("Supply drying up", W, "The value listed for sale dropped at least 40%. When sellers vanish, the price often jumps next."),
      list(drying, (r) => `<span class="up">${fmtPct(r.fsCh * 100)}</span><small>for sale</small>`, "Nothing right now.") +
      `<div class="empty" style="margin-top:4px">Thin markets are left out of these lists.</div>`) +
    section("d-cats", h2("Categories", "share of buyers", "Typical buyer share in each category."), `
    ${catList.map((x) => {
      const w = Math.min(50, Math.abs(x.c) / 2);
      return `<div class="catrow" data-zoom="${esc(x.cat)}">${iconHtml(x.top, 20)}<span>${esc(x.cat)}</span>
        <div class="bar"><i style="${x.c >= 0 ? `left:50%;width:${w}%;background:var(--up)` : `right:50%;width:${w}%;background:var(--down)`}"></i></div>
        <span class="v ${cls(x.c)}">${Math.round(50 + x.c / 2)}%</span></div>`;
    }).join("")}`);
}

// ------------------------------------------------------------ generated icons
// GGG's catalog has no icon for some items (mostly gems). They get a small drawn icon:
// a faint outlined square with a gem / rune shape, or the item's first letter, in muted grey.
function genIcon(r, size = 22) {
  const c = r.cat || "", ink = "rgba(255,255,255,.32)";
  let glyph;
  if (/gem/i.test(c)) glyph = `<path d="M12 6 16.5 10.5 12 18 7.5 10.5Z" fill="none" stroke="${ink}" stroke-width="1.3" stroke-linejoin="round"/>`;
  else if (/rune/i.test(c)) glyph = `<circle cx="12" cy="12" r="5.5" fill="none" stroke="${ink}" stroke-width="1.3"/><path d="M12 8.5v7" stroke="${ink}" stroke-width="1.3"/>`;
  else glyph = `<text x="12" y="16" text-anchor="middle" font-size="11" font-weight="600" fill="${ink}" font-family="sans-serif">${esc((r.name || "?").replace(/^[^A-Za-z0-9]+/, "")[0] || "?")}</text>`;
  return `<svg class="gicon" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="rgba(255,255,255,.03)" stroke="rgba(255,255,255,.14)"/>${glyph}</svg>`;
}
function iconHtml(r, size = 22) {
  return r.icon ? `<img src="${r.icon}" alt="" loading="lazy" width="${size}" height="${size}">` : genIcon(r, size);
}

// Small settings remembered between visits (sidebar open, folded sections).
const prefs = (() => { try { return JSON.parse(localStorage.getItem("exiledStreet") || "{}"); } catch { return {}; } })();
function savePrefs() { try { localStorage.setItem("exiledStreet", JSON.stringify(prefs)); } catch {} }
prefs.closed = prefs.closed || {};

// A fold-able sidebar section: click the heading to open or close it.
function section(key, head, body) {
  return `<section class="acc${prefs.closed[key] ? " closed" : ""}" data-k="${esc(key)}"><h2 class="acch"><span class="arr">▾</span>${head}</h2><div class="accb">${body}</div></section>`;
}

// --------------------------------------------------------------------- tooltip
const NO_HOVER = matchMedia("(hover: none)").matches;   // touch screens: a tap opens the detail view instead
function showTip(e, r) {
  if (NO_HOVER) return;
  const tip = $("tip");
  const n = r.p.length;
  const demandView = state.colour === "demand" && r.share;
  const ser = demandView ? { unit: "%", s: r.share.map((x) => (x == null ? null : x * 100)) } : seriesFor(r);
  const unit = ser.unit === "ex*" ? "ex" : ser.unit;
  const sparkNote = demandView ? "Buyer share of open orders" : "Price vs market";
  // One change row: vs market, or the chosen currency (a currency is never shown priced in itself).
  let cu = state.currency === "auto" ? "market" : state.currency;
  if (cu !== "market" && r.id === SELF_ID[cu]) cu = "market";
  const ch = { market: r.chMkt, ex: r.chEx, div: r.chDiv, ch: r.chCh }[cu];
  const chLabel = cu === "market" ? "vs market" : "in " + UNITS[cu][0];
  const bs = buyShare(r), st = stability(r);
  tip.innerHTML = `
    <div class="hd">${iconHtml(r, 40)}
      <div><b>${esc(r.name)}${r.thin ? ` <span class="tag">thin</span>` : ""}</b><small>${esc(r.cat)}</small></div></div>
    <div style="color:var(--muted);font-size:11px">${sparkNote}, last ${fmtHours(sparkSpan(n))}${state.window < sparkSpan(n) ? ` · shaded = last ${winLabel()}` : ""}</div>
    ${sparkline(ser.s, unit, r)}
    <table>
      <tr><td>Price</td><td><b>${fmtPrice(r)}</b> · ${otherPrices(r)}</td></tr>
      ${(() => { const x = extremeOf(r); return x ? `<tr><td></td><td><span class="xbadge ${x.kind}">${x.kind === "high" ? "▲" : "▼"} At its ${x.text}</span></td></tr>` : ""; })()}
      <tr><td>${chLabel}, ${winLabel()}</td><td class="${cls(ch)}">${fmtPct(ch == null ? null : ch * 100)}${ch != null ? ` <span class="ft">(from ${fromPrice(r, ch, cu)})</span>` : ""}</td></tr>
      <tr class="sep"><td>Traded ${winLabel()}</td><td>${r.n ? fmtCount(countTraded(r, n - Math.min(state.window, n), n - 1)) + " items · " : ""}${fmtEx(r.vol)}</td></tr>
      <tr><td>Activity</td><td>${r.spike != null ? `${activityWord(r.spike)} <span class="ft">· ${r.spike.toFixed(1)}× usual</span>` : "–"}</td></tr>
      ${r.depth != null && r.id !== EX ? `<tr><td>Listed now</td><td>${fmtEx(r.depth)}${bs != null ? ` <span class="ft">·</span> <span class="${bs >= 0.5 ? "up" : "down"}">${Math.round(bs * 100)}% buyers</span>` : ""}</td></tr>` : ""}
      ${st ? `<tr><td>Stability</td><td>${st.word} <span class="ft">· ${stabilityText(st).replace(" per hour", "/h")}</span></td></tr>` : ""}
    </table>
    ${(() => { const g = guideFor(r); return g && g.videos.length ? `<div class="ghint">▶ ${g.videos.length} possibly related guide${g.videos.length > 1 ? "s" : ""} · click to see</div>` : ""; })()}
    <div style="color:var(--muted);font-size:11px;margin-top:6px">Click for details · Ctrl+click for poe2db</div>`;
  tip.style.display = "block";
  const pad = 18, tw = tip.offsetWidth, th = tip.offsetHeight;
  let x = e.clientX + pad, y = e.clientY + pad;
  if (x + tw > innerWidth) x = e.clientX - tw - pad;
  if (y + th > innerHeight) y = innerHeight - th - 4;
  tip.style.left = x + "px"; tip.style.top = y + "px";
}
function hideTip() { $("tip").style.display = "none"; }

// Hours the tooltip chart covers: the window plus some context, at least 48h.
function sparkSpan(n) { return Math.min(n, Math.max(48, Math.round(state.window * 1.5))); }

function sparkline(full, unit, r) {
  const W = 266, H = 54;
  const span = sparkSpan(full.length);
  const series = full.slice(full.length - span);
  const pts = series.map((v, i) => [i, v]).filter((p) => p[1] != null);
  if (pts.length < 2) return "";
  const n = series.length - 1;
  const vals = pts.map((p) => p[1]);
  const lo = Math.min(...vals), hi = Math.max(...vals), range = hi - lo || hi || 1;
  // Labels get their own left margin, sized to the longer label, so the line never runs under them.
  // Both labels in one currency: the chosen one, or (Auto) Divine only if the low end is worth 1+ Divine too.
  // A currency is never labelled in itself (Divine Orb in ex, Exalted Orb in div).
  let au = state.currency === "auto" ? (state.divNow && lo >= state.divNow ? "div" : "ex") : state.currency;
  if (r && r.id === SELF_ID[au]) au = r.id === EX ? "div" : "ex";
  const lbl = (v) => unit === "%" ? Math.round(v) + "% buyers" : unit === "ex" ? fmtIn(v / rateOf(au), au) : `${fmtNum(v)} ${unit}`;
  const hiTxt = lbl(hi), loTxt = lbl(lo);
  const L = Math.ceil(Math.max(hiTxt.length, loTxt.length) * 5.2) + 8;
  const PW = W - L;
  const xy = pts.map(([i, v]) => `${(L + (i / n) * PW).toFixed(1)},${(H - 5 - ((v - lo) / range) * (H - 10)).toFixed(1)}`);
  const up = vals[vals.length - 1] >= vals[0];
  const winX = L + Math.max(0, ((n - state.window) / n) * PW);
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect x="${winX}" y="0" width="${W - winX}" height="${H}" fill="rgba(255,255,255,.05)"/>
    <line x1="${L - 3}" x2="${L - 3}" y1="2" y2="${H - 2}" stroke="#2b2f3b"/>
    <text x="${L - 6}" y="9" text-anchor="end" fill="#8a90a2" font-size="9">${hiTxt}</text>
    <text x="${L - 6}" y="${H - 2}" text-anchor="end" fill="#8a90a2" font-size="9">${loTxt}</text>
    <polyline fill="none" stroke="${up ? "#3ddc73" : "#ff5a5f"}" stroke-width="1.6" points="${xy.join(" ")}"/></svg>`;
}

// --------------------------------------------------------------- detail view
const RANGES = [[24, "24h"], [72, "3 days"], [168, "7 days"], [720, "30 days"]];

// Opening an item adds a browser history step, so Back closes it again.
function openDetail(id, { push = true } = {}) {
  if (!state.rowsById.has(id)) return;
  const n = state.data.hours.length;
  state.detail = { id, range: Math.min(168, n), hover: null };
  renderDetail();
  writeHash(push && !(history.state && history.state.detail));
}
function closeDetail() {
  if (!state.detail) return;
  state.detail = null;
  $("detail").hidden = true;
  if (history.state && history.state.detail) { skipPop = true; history.back(); }
  else writeHash();
}

function renderDetail() {
  const d = state.detail, r = state.rowsById.get(d.id);
  if (!r) return closeDetail();
  const n = r.p.length;
  const ranges = RANGES.filter(([h]) => h <= n);
  if (!ranges.length || ranges[ranges.length - 1][0] < n) ranges.push([n, "All " + fmtHours(n)]);
  // "Adjust for market" on: changes vs the market. Off: plain price in the chosen currency.
  // A currency priced in itself is always 1, so it is shown in Exalted (Exalted itself in Divine).
  let view = state.adjust ? "market" : priceUnit(r);
  if (view !== "market" && r.id === SELF_ID[view]) view = r.id === EX ? "div" : "ex";
  const ser = seriesFor(r, view);
  const unit = ser.unit === "ex*" ? "ex" : ser.unit;
  const chg = (W) => { const c = changeFor(r, W, view);
    return `<td class="${cls(c)}">${fmtPct(pct100(c))}${c != null ? `<small class="ft">from ${fromPrice(r, c, view)}</small>` : ""}</td>`; };
  const liq = liquidity(r), bs = buyShare(r);
  const total = r.pairs.reduce((s, x) => s + x, 0) || 1;
  const pairNames = ["Exalted", "Divine", "Chaos", "Other items"];
  const pairColors = ["#c8a252", "#6fa8ff", "#b77ce0", "#5b6275"];
  const vol24 = r.v.slice(-24).reduce((s, x) => s + (x || 0), 0);
  const st = stability(r);

  $("detail").hidden = false;
  $("dbody").innerHTML = `
    <div class="dhead">
      ${iconHtml(r, 48)}
      <div class="dtitle"><b><a href="${esc(poe2dbUrl(r.name))}" target="_blank" rel="noopener noreferrer" title="Open on poe2db.tw">${esc(r.name)}</a>
        <button class="dstar${isWatched(r.id) ? " on" : ""}" id="dstar" aria-pressed="${isWatched(r.id)}" title="${isWatched(r.id) ? "Stop watching" : "Watch this item: it shows in the sidebar and gets a ★ on the map"}">${isWatched(r.id) ? "★" : "☆"}</button></b><small>${esc(r.cat)}${r.thin ? ` · <span class="tag" title="${esc(HELP.thin)}">thin market</span>` : ""}${(() => { const x = extremeOf(r, view); return x ? ` · <span class="xbadge ${x.kind}">${x.kind === "high" ? "▲" : "▼"} ${x.label} ${x.kind}</span>` : ""; })()}</small></div>
      <div class="dprice"><b>${fmtPrice(r, undefined, displayUnit() === "ch" ? "chaos" : undefined)}</b><small>${otherPrices(r, "chaos")}</small></div>
      <button class="dclose" id="dclose" title="Close (Esc)">×</button>
    </div>
    <div class="dsum">${summaryOf(r, view)}</div>
    <div class="dctl">
      <span class="seg" id="drange">${ranges.map(([h, l]) =>
        `<button data-v="${h}" class="${Math.min(h, n) === d.range ? "on" : ""}">${l}</button>`).join("")}</span>
      <span class="seg" id="dtabs">${CHART_TABS.map(([v, l]) =>
        `<button data-v="${v}" class="${v === (state.chartTab || "price") ? "on" : ""}">${l}</button>`).join("")}</span>
      <label class="dadj"><input type="checkbox" id="dadjust" ${state.adjust ? "checked" : ""}> Adjust for market ${info(HELP.adjust)}</label>
      <span class="dlinks"><a id="dcopy" class="link" title="Copy a link to this item, to share it">Copy link</a><a id="donmap" class="link">Show on map</a>
      <a class="link ext" href="${esc(poe2dbUrl(r.name))}" target="_blank" rel="noopener noreferrer"
        title="Open this item on poe2db.tw">poe2db ↗</a></span>
    </div>
    <div id="dread" class="dread"></div>
    <div id="dchart"></div>
    <div class="dgrid">
      <div><h3>Change <small>${view === "market" ? "vs market" : "in " + UNITS[view][0]}</small> ${info(HELP.change)}</h3>
        <table class="dtable"><tr><td>1h</td>${chg(1)}</tr><tr><td>24h</td>${chg(24)}</tr>
          <tr><td>3 days</td>${chg(72)}</tr><tr><td>7 days</td>${chg(Math.min(168, n - 1))}</tr>
          ${st ? `<tr><td>Stability, 24h ${info(HELP.stability)}</td><td>${st.word}<small class="ft">${stabilityText(st)} · band ${fmtBand(r, st.lo, st.hi)}</small></td></tr>` : ""}</table></div>
      <div><h3>Activity</h3>
        <table class="dtable">
          <tr><td>Traded 24h ${info(HELP.traded)}</td><td>${r.n ? fmtCount(countTraded(r, n - 24, n - 1)) + " items · " : ""}${fmtEx(vol24)}</td></tr>
          <tr><td>Activity, last 3h ${info(HELP.activity)}</td><td>${r.spike != null ? `${activityWord(r.spike)}<small class="ft">${r.spike.toFixed(1)}× usual</small>` : "–"}</td></tr>
          ${r.id === EX ? "" : `<tr><td>Listed now ${info(HELP.listed + " " + HELP.buyers)}</td><td>${fmtEx(r.depth)}${bs != null ? `<small class="ft"><span class="up">${Math.round(bs * 100)}% buyers</span> · <span class="down">${100 - Math.round(bs * 100)}% sellers</span></small>` : ""}</td></tr>
          <tr><td>Liquidity ${info(HELP.liquidity)}</td><td>${liq ? `${liq.word}<small class="ft">~${liq.h < 10 ? liq.h.toFixed(1) : Math.round(liq.h)}h of trading listed</small>` : "–"}</td></tr>`}</table></div>
      <div><h3>Traded against <small>last 24h</small> ${info(HELP.pairs)}</h3>
        <div class="pairbar">${r.pairs.map((u, i) => u ? `<i style="width:${(u / total) * 100}%;background:${pairColors[i]}"></i>` : "").join("")}</div>
        ${r.pairs.map((u, i) => u ? `<div class="pairrow"><span><i style="background:${pairColors[i]}"></i>${pairNames[i]}</span><b>${u / total < 0.01 ? "<1" : Math.round((u / total) * 100)}%</b></div>` : "").join("")}
      </div>
    </div>
    ${guidesHtml(r)}`;

  drawDetailChart(r, ser.s, unit, view);
  $("dtabs").querySelectorAll("button").forEach((b) => (b.onclick = () => {
    state.chartTab = b.dataset.v;
    $("dtabs").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    drawDetailChart(r, ser.s, unit, view);
  }));
  $("dclose").onclick = closeDetail;
  $("donmap").onclick = () => { const cat = r.cat; closeDetail(); state.view = "map"; syncControls(); state.zoom = cat; state.focus = r.id; render(); };
  $("dstar").onclick = () => toggleWatch(r.id);
  $("dcopy").onclick = () => copyLink($("dcopy"));
  $("drange").querySelectorAll("button").forEach((b) => (b.onclick = () => { d.range = Math.min(+b.dataset.v, n); renderDetail(); }));
  $("dadjust").onchange = (e) => { state.adjust = e.target.checked; renderDetail(); };
}
function pct100(c) { return c == null ? null : c * 100; }

// One or two plain sentences that read the numbers for you.
function summaryOf(r, view) {
  const n = r.p.length;
  const ctx = view === "market" ? "against the market" : "in " + UNITS[view][0];
  const ch24 = changeFor(r, 24, view), ch72 = n > 72 ? changeFor(r, 72, view) : null;
  const move = (c) => Math.abs(c) < 0.02 ? "flat" : (c > 0 ? "up " : "down ") + fmtPct(Math.abs(c) * 100).replace("+", "");
  const parts = [];
  if (ch24 != null) {
    let t = `${move(ch24) === "flat" ? "Flat" : move(ch24).replace(/^./, (x) => x.toUpperCase())} ${ctx} in the last 24h`;
    if (ch72 != null && Math.abs(ch72 - ch24) > 0.05) t += `, ${move(ch72)} over 3 days`;
    parts.push(t + ".");
  }
  const act = [];
  if (r.spike != null && r.spike >= 1.5) act.push(`trading is ${r.spike.toFixed(1)}× busier than usual`);
  else if (r.spike != null && r.spike < 0.5) act.push("trading is quieter than usual");
  const bs = buyShare(r);
  if (bs != null && bs >= 0.6) act.push("there are more buyers than sellers");
  else if (bs != null && bs <= 0.4) act.push("there are more sellers than buyers");
  const st = stability(r);
  if (st && st.word === "Choppy" && !r.thin) act.push(`the price is choppy (${stabilityText(st)})`);
  if (act.length) parts.push(act.slice(0, 2).join(", and ").replace(/^./, (c) => c.toUpperCase()) + ".");
  return parts.join(" ");
}

// YouTube guides published shortly before this item's spike (built by guides.py).
function guideFor(r) {
  const g = state.guides;
  if (!g || g.league !== state.league) return null;
  return g.items[r.id] || null;
}
function guidesHtml(r) {
  const e = guideFor(r);
  if (!e) return "";
  const t0 = e.spikeStart;
  const when = (ts) => {
    const h = Math.round((t0 - ts) / 3600);
    return h > 0 ? `${fmtAge(h)} before the spike` : h < 0 ? `${fmtAge(-h)} after it started` : "as the spike started";
  };
  const vids = e.videos.length
    ? e.videos.map((v) => `<a class="gvid" href="https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}" target="_blank" rel="noopener noreferrer">
        ${v.thumb ? `<img src="${esc(v.thumb)}" alt="" loading="lazy">` : ""}
        <span><b>${esc(v.title)}</b><small>${esc(v.channel)} · ${fmtNum(v.views || 0)} views · ${when(v.published)}</small></span></a>`).join("")
    : `<div class="muted">No YouTube guides mentioning this item were posted in the 3 days before the spike.</div>`;
  return `<div class="guides"><h3>Possibly related guides <small>spike: ${esc(e.reason)} · started ${new Date(t0 * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}</small></h3>
    ${vids}
    <div class="gnote">Matched by name and timing, not proof: a guide posted just before a spike is a likely cause, but news, patches or streamers can also move prices.</div></div>`;
}

// poe2db page for an item: spaces become underscores, apostrophes stay, and suffixes such as
// "(Level 20)" are dropped (poe2db has one page per base item).
function poe2dbUrl(name) {
  const slug = name.replace(/\s*\([^)]*\)\s*/g, " ").trim().replace(/\s+/g, "_");
  return "https://poe2db.tw/us/" + encodeURIComponent(slug).replace(/%27/g, "'");
}

const CHART_TABS = [["price", "Price"], ["volume", "Volume"], ["listed", "Listed"], ["buyers", "Buyers"]];

// The detail chart: one chart at a time (Price / Volume / Listed / Buyers), chosen with tabs.
// Hovering shows every value for that hour in the line above, whichever chart is shown.
function drawDetailChart(r, series, unit, view) {
  const d = state.detail, tab = state.chartTab || "price", n = series.length, start = n - d.range;
  const hours = state.data.hours.slice(start);
  const s = series.slice(start), v = r.v.slice(start);
  const ds = (r.ds || []).slice(start), db = (r.db || []).slice(start);
  const sh = (r.share || []).slice(start);
  const totalDepth = ds.map((a, i) => (a || 0) + (db[i] || 0));
  // Chart height follows the window, so the whole detail view fits without scrolling.
  // Drawn at the panel's real width (up to 1100), so text stays readable on small screens.
  const W = Math.round(Math.min(1100, Math.max(320, $("dchart").clientWidth || 1100))), L = W < 600 ? 48 : 64, R = 12, PW = W - L - R, T = 10,
    PH = Math.round(W < 600 ? 200 : Math.max(150, Math.min(280, innerHeight - 600))), H = T + PH + 22;
  const x = (i) => L + (s.length > 1 ? (i / (s.length - 1)) * PW : PW / 2);

  // Price axis currency: the view's, or the chosen Currency (Auto = Divine if the top is worth 1+ Divine).
  const pv = s.filter((t) => t != null);
  let axisU = unit === "ex" ? (view === "ex" ? "ex" : displayUnit()) : null;
  if (axisU === "auto") axisU = state.divNow && Math.max(...pv) >= state.divNow ? "div" : "ex";
  if (axisU && r.id === SELF_ID[axisU]) axisU = r.id === EX ? "div" : "ex";
  const axisRate = axisU ? rateOf(axisU) : 1;
  const priceTxt = (t) => (axisU ? fmtEx(t, undefined, axisU) : fmtNum(t) + " " + unit);

  // What each tab draws: values to scale, how to label the axis, and the caption.
  let lo = 0, hi = 1, tickFmt, body = "", dotY = null, caption;
  const line = (arr, yf, color, w = 1.6) => {
    let path = "", pen = false;
    arr.forEach((t, i) => { if (t == null) { pen = false; return; } path += `${pen ? "L" : "M"}${x(i).toFixed(1)},${yf(t).toFixed(1)}`; pen = true; });
    return `<path d="${path}" fill="none" stroke="${color}" stroke-width="${w}"/>`;
  };
  const yOf = (t) => T + PH - ((t - lo) / (hi - lo || 1)) * PH;
  const per = view === "market" ? ", adjusted for market-wide moves" : "";
  if (tab === "price") {
    // Scale to the 1st–99th percentile, so one broken hour (e.g. at league start) can't squash the line.
    const q = [...pv].sort((a, b) => a - b);
    lo = q[Math.floor((q.length - 1) * 0.01)]; hi = q[Math.ceil((q.length - 1) * 0.99)];
    if (lo === hi) { lo *= 0.95; hi *= 1.05; }
    const pad = (hi - lo) * 0.08; lo = Math.max(0, lo - pad); hi += pad;
    tickFmt = (t) => (axisU ? fmtNum(t / axisRate) : fmtNum(t));
    const up = pv.length > 1 && pv[pv.length - 1] >= pv[0];
    const clampY = (t) => yOf(Math.min(hi, Math.max(lo, t)));
    body = line(s, clampY, up ? "#3ddc73" : "#ff5a5f", 1.9);
    dotY = (i) => (s[i] != null ? clampY(s[i]) : null);
    caption = `What one ${esc(r.name)} cost each hour, in ${axisU ? UNITS[axisU][0] : UNITS[view] ? UNITS[view][0] : "Exalted"}${per}. ${NO_HOVER ? "Touch the chart" : "Hover"} for details.`;
  } else if (tab === "volume") {
    hi = Math.max(1, ...v) * 1.05;
    tickFmt = (t) => (t ? fmtEx(t) : "0");
    const bw = Math.max(1, PW / s.length - 1);
    body = v.map((t, i) => t ? `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${yOf(t).toFixed(1)}" width="${bw.toFixed(1)}" height="${(T + PH - yOf(t)).toFixed(1)}" fill="#6b7598"/>` : "").join("");
    caption = "How much was traded each hour (value). Tall bars are busy hours.";
  } else if (tab === "listed") {
    hi = Math.max(1, ...totalDepth) * 1.05;
    tickFmt = (t) => (t ? fmtEx(t) : "0");
    const thinY = yOf(Math.min(THIN_DEPTH, hi));
    body = line(totalDepth, yOf, "#c8a252", 1.7) + line(ds, yOf, "#6fa8ff", 1.5) +
      (THIN_DEPTH < hi ? `<line x1="${L}" x2="${W - R}" y1="${thinY}" y2="${thinY}" stroke="#ff5a5f" stroke-dasharray="3 3" opacity=".6"/>
        <text x="${W - R - 4}" y="${thinY - 4}" text-anchor="end" class="ax" fill="#ff8a8d">thin-market line</text>` : "");
    caption = `Value of open orders each hour: <b style="color:#c8a252">everything listed</b> (buy + sell) and <b style="color:#6fa8ff">what's for sale</b>. The gap between them is buyers.`;
  } else {
    lo = 0; hi = 1;
    tickFmt = (t) => Math.round(t * 100) + "%";
    body = `<rect x="${L}" y="${T}" width="${PW}" height="${PH / 2}" fill="rgba(36,190,82,.07)"/>
      <rect x="${L}" y="${T + PH / 2}" width="${PW}" height="${PH / 2}" fill="rgba(232,45,52,.07)"/>
      <text x="${W - R - 6}" y="${T + 14}" text-anchor="end" class="ax" fill="#7dffa8">more buyers</text>
      <text x="${W - R - 6}" y="${T + PH - 6}" text-anchor="end" class="ax" fill="#ff8a8d">more sellers</text>
      <line x1="${L}" x2="${W - R}" y1="${yOf(0.5)}" y2="${yOf(0.5)}" stroke="#8a90a2" stroke-dasharray="4 3"/>` +
      line(sh, yOf, "#7dffa8", 1.8);
    dotY = (i) => (sh[i] != null ? yOf(sh[i]) : null);
    caption = "Share of open orders from buyers. Above the 50% line means more buyers than sellers.";
  }
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => lo + (hi - lo) * f);
  const xt = [];
  hours.forEach((hr, i) => {
    const dt = new Date(hr * 1000);
    if (d.range <= 24 ? dt.getHours() % 6 === 0 : dt.getHours() === 0) xt.push([i, dt]);
  });
  // Narrow charts: skip labels that would sit closer than 56px to the previous one.
  for (let k = 1, last = 0; k < xt.length; k++) {
    if (x(xt[k][0]) - x(xt[last][0]) < 56) { xt.splice(k, 1); k--; } else last = k;
  }
  const fmtTick = (dt) => d.range <= 24
    ? dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : dt.toLocaleDateString([], { weekday: "short", day: "numeric" });

  const rest = () => { $("dread").innerHTML = `<span class="dcap">${caption}</span>`; };
  $("dchart").innerHTML = `<svg id="dsvg" viewBox="0 0 ${W} ${H}" width="100%">
    ${yTicks.map((t) => `<line x1="${L}" x2="${W - R}" y1="${yOf(t)}" y2="${yOf(t)}" stroke="#262a35"/>
      <text x="${L - 6}" y="${yOf(t) + 3}" text-anchor="end" class="ax">${tickFmt(t)}</text>`).join("")}
    ${xt.map(([i, dt]) => `<line x1="${x(i)}" x2="${x(i)}" y1="${T}" y2="${T + PH}" stroke="#22252f"/>
      <text x="${x(i)}" y="${H - 4}" text-anchor="middle" class="ax">${fmtTick(dt)}</text>`).join("")}
    ${body}
    <line id="dcross" x1="0" x2="0" y1="${T}" y2="${T + PH}" stroke="#fff" opacity="0"/>
    <circle id="ddot" r="3.5" fill="#fff" opacity="0"/>
    <rect x="${L}" y="0" width="${PW}" height="${H}" fill="transparent" id="dhit"/>
  </svg>`;

  const read = (i) => {
    const dt = new Date(hours[i] * 1000);
    const on = (k) => (k === tab ? ' class="hl"' : "");
    $("dread").innerHTML = `<b>${dt.toLocaleString([], { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</b>
      · <span${on("price")}>price <b>${s[i] == null ? "no trades" : priceTxt(s[i])}</b></span>
      · <span${on("volume")}>traded <b>${r.n ? fmtCount(r.n[start + i] || 0) + " items" : ""}${r.n && v[i] ? " (" + fmtEx(v[i], start + i) + ")" : r.n ? "" : fmtEx(v[i], start + i)}</b></span>
      · <span${on("listed")}>listed <b>${fmtEx(totalDepth[i], start + i)}</b> (${fmtEx(ds[i] || 0, start + i)} for sale)</span>
      ${sh[i] != null ? ` · <span${on("buyers")}>buyers <b>${Math.round(sh[i] * 100)}%</b></span>` : ""}`;
  };
  rest();
  const svg = $("dsvg"), cross = $("dcross"), dot = $("ddot");
  $("dhit").onmousemove = (e) => {
    const pt = svg.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM().inverse());
    const i = Math.max(0, Math.min(s.length - 1, Math.round(((p.x - L) / PW) * (s.length - 1))));
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("opacity", ".35");
    const yy = dotY && dotY(i);
    if (yy != null) { dot.setAttribute("cx", x(i)); dot.setAttribute("cy", yy); dot.setAttribute("opacity", "1"); }
    else dot.setAttribute("opacity", "0");
    read(i);
  };
  $("dhit").onmouseleave = () => { cross.setAttribute("opacity", "0"); dot.setAttribute("opacity", "0"); rest(); };
}

// ----------------------------------------------------------------- formatting
// Which currency amounts are shown in: the Currency control ("auto" = Divine once worth 1+ Divine).
function displayUnit() {
  return state.currency;
}
// Ex per one unit of a currency, today or at hour `i`.
function rateOf(unit, i) {
  if (unit === "ex") return 1;
  const B = state.data && state.data.leagues[state.league] ? baseRates() : null;
  const series = B && B[unit];
  if (i != null && series && series[i]) return series[i];
  return unit === "div" ? state.divNow : state.chNow;
}
const UNIT_WORD = { ex: "ex", div: "div", ch: "c" };
const SELF_ID = { ex: EX, div: DIV, ch: CHAOS };
// An Ex amount, in the currency the user is viewing (see displayUnit).
// `i` = hour index, to convert at that hour's rate instead of today's.
function fmtEx(ex, i, unit = displayUnit()) {
  if (ex == null || !isFinite(ex)) return "–";
  if (unit === "auto") { const d = rateOf("div", i); unit = d && Math.abs(ex) >= d ? "div" : "ex"; }
  const r = rateOf(unit, i);
  return r ? fmtNum(ex / r) + " " + UNIT_WORD[unit] : fmtNum(ex) + " ex";
}
// An item's price as a number in a unit (exactly 1 when the item is that currency).
function priceNum(r, unit) {
  if (r.id === { ex: EX, div: DIV, ch: CHAOS }[unit]) return 1;
  const rate = unit === "ex" ? 1 : unit === "div" ? r.divNow : r.chNow;
  return rate && r.exNow != null ? r.exNow / rate : null;
}
// A price number in a unit. Very cheap things read better the other way round:
// 0.0052 div -> "193 per div".
function fmtIn(v, unit, word) {
  const w = word || UNIT_WORD[unit];
  if (v == null || !isFinite(v)) return "–";
  if (v > 0 && v < 0.1) return fmtNum(1 / v) + " per " + w;
  return (v === 1 ? "1" : fmtNum(v)) + " " + w;
}
function autoUnit(r) { return r.divNow && Math.abs(r.exNow) >= r.divNow ? "div" : "ex"; }
function priceUnit(r, unit = displayUnit()) { return unit === "auto" ? autoUnit(r) : unit; }
function fmtPrice(r, unit = displayUnit(), word) {
  const u = priceUnit(r, unit);
  return fmtIn(priceNum(r, u), u, word);
}
// The price in the other two currencies, as a subtitle under the main price.
function otherPrices(r, chaosWord = "c") {
  const main = priceUnit(r);
  return ["ex", "div", "ch"].filter((u) => u !== main)
    .map((u) => fmtPrice(r, u, u === "ch" ? chaosWord : undefined)).join(" · ");
}
// "303 div": the price at the start of a change, in the viewed currency.
function fromPrice(r, ch, view) {
  let u = view === "market" ? priceUnit(r) : view;
  if (r.id === SELF_ID[u]) u = r.id === EX ? "div" : "ex";
  const now = priceNum(r, u);
  return now == null || ch == null ? "–" : fmtIn(now / (1 + ch), u);
}

// ---- plain words for numbers
function activityWord(x) {
  if (x == null) return null;
  return x >= 3 ? "Very busy" : x >= 1.5 ? "Busy" : x >= 0.67 ? "Normal" : x >= 0.33 ? "Quiet" : "Very quiet";
}
// Liquidity: how many hours of normal trading the open orders could absorb.
function liquidity(r) {
  const n = r.v.length;
  const vol24 = r.v.slice(-24).reduce((s, x) => s + (x || 0), 0);
  if (r.depth == null || !vol24 || r.id === EX) return null;
  const h = r.depth / (vol24 / 24);
  return { h, word: h < 1 ? "Very low" : h < 3 ? "Low" : h < 10 ? "Medium" : "High" };
}
// Share of open orders (by value) on the buying side, latest hour.
function buyShare(r) {
  if (r.id === EX || !r.ds) return null;
  if (r.bsNow != null) return r.bsNow;
  const i = lastIndex(r.p, r.p.length - 1);
  if (i < 0) return null;
  const sell = r.ds[i] || 0, buy = r.db[i] || 0;
  return sell + buy > 0 ? buy / (sell + buy) : null;
}
// Is the price (in the viewed currency) at its highest/lowest of the last 7 days (or since
// the league started, if that's shorter)? Compares 3-hour medians so one odd hour doesn't count.
function extremeOf(r, mode = state.mode) {
  const s = seriesFor(r, mode).s, n = s.length;
  const span = Math.min(168, state.leagueHours || 168, n);
  if (span < 36) return null;
  const med = (i) => { const xs = s.slice(Math.max(0, i - 2), i + 1).filter((x) => x != null); return xs.length ? median(xs) : null; };
  const now = med(n - 1);
  if (now == null) return null;
  let hi = -Infinity, lo = Infinity;
  for (let i = n - span; i < n - 3; i++) { const m = med(i); if (m != null) { hi = Math.max(hi, m); lo = Math.min(lo, m); } }
  if (!isFinite(hi)) return null;
  const label = span >= 168 ? "7d" : "league";
  if (now >= hi) return { kind: "high", label, text: label === "7d" ? "7-day high" : "highest since the league started" };
  if (now <= lo) return { kind: "low", label, text: label === "7d" ? "7-day low" : "lowest since the league started" };
  return null;
}
// Price stability over the last 24 hours: the typical back-and-forth move from one hour to the
// next (each hour vs the average of its neighbours, so a steady trend doesn't count), and the
// price band the item traded in (10th–90th percentile of hourly prices, in Ex).
function stability(r) {
  if (r._stab !== undefined) return r._stab;
  r._stab = null;
  if ([EX].includes(r.id)) return null;
  const ps = r.p.slice(-24).filter((x, i, a) => x != null && r.v[r.v.length - a.length + i]);
  if (ps.length < 12) return null;
  const wig = [];
  for (let i = 1; i < ps.length - 1; i++) wig.push(Math.abs(ps[i] / ((ps[i - 1] + ps[i + 1]) / 2) - 1));
  const q = [...ps].sort((a, b) => a - b);
  const m = median(wig);
  r._stab = { move: m, lo: q[Math.floor(q.length * 0.1)], hi: q[Math.min(q.length - 1, Math.floor(q.length * 0.9))],
              word: m < 0.03 ? "Stable" : m < 0.1 ? "Normal" : "Choppy" };
  return r._stab;
}
// "1.13 – 1.51 ex": a band of Ex prices in the item's display currency.
function fmtBand(r, lo, hi) {
  let u = priceUnit(r);
  // A currency priced in itself is always 1: show its band in Ex (or Divine, for Exalted) instead.
  if (r.id === { ex: EX, div: DIV, ch: CHAOS }[u]) u = r.id === EX ? "div" : "ex";
  const rate = u === "ex" ? 1 : u === "div" ? r.divNow : r.chNow;
  if (!rate) return fmtEx(lo) + " – " + fmtEx(hi);
  const lv = lo / rate, hv = hi / rate, w = UNIT_WORD[u];
  if (hv < 0.1) return `${fmtNum(1 / hv)} – ${fmtNum(1 / lv)} per ${w}`;   // cheap: "150 – 201 per div"
  const a = fmtIn(lv, u), b2 = fmtIn(hv, u);
  return a.endsWith(" " + w) && !a.includes(" per ") ? a.slice(0, -w.length - 1) + " – " + b2 : a + " – " + b2;
}
function stabilityText(st) {
  return `±${(st.move * 100).toFixed(st.move < 0.1 ? 1 : 0)}% per hour`;
}

// One-line ⓘ explanation shown on hover.
function info(text) { return `<span class="info" title="${esc(text)}">ⓘ</span>`; }
const HELP = {
  change: "How much the price moved. 'vs market' compares it with the typical item, so changes in the Exalted Orb's own value don't count.",
  traded: "How many of this item changed hands on the Currency Exchange in the last 24 hours, and their total value.",
  adjust: "On: the price is adjusted for market-wide moves, so changes in the Exalted Orb's own value don't count. Off: the plain price in your chosen currency.",
  activity: "Trading in the last 3 hours compared with an average hour before that.",
  listed: "Value of all open orders right now: items for sale plus currency offered by buyers.",
  liquidity: "How many hours of normal trading the open orders could cover. Low means a few trades can move the price.",
  buyers: "The split shows how much of that value is buyers vs sellers. More buyers than sellers often pushes the price up.",
  pairs: "Which currency people paid with in the last 24 hours. 'Other items' means swaps for non-currency items.",
  thin: `Under ${THIN_DEPTH} ex listed on both sides: a handful of trades can move the price a lot.`,
  stability: "How much the price bounces back and forth from hour to hour over the last 24h (a steady rise or fall doesn't count). Stable: under ±3%. Normal: ±3–10%. Choppy: over ±10%, so timing your trade matters. The band is the range most hours traded in.",
};

// Number of items traded, summed over the last `h` hours (or the hours [from, to]).
function countTraded(r, from, to) {
  if (!r.n) return null;
  let c = 0;
  for (let i = Math.max(0, from); i <= to; i++) c += r.n[i] || 0;
  return c;
}
function fmtCount(c) {
  if (c == null) return "–";
  return c >= 1e4 ? fmtNum(c) : Math.round(c).toLocaleString();
}
function fmtNum(v) {
  if (v == null || !isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (v / 1e3).toFixed(1) + "k";
  if (a >= 100) return v.toFixed(0);
  if (a >= 1) return v.toFixed(2);
  return v.toPrecision(2);
}
function fmtPct(v) {
  if (v == null || !isFinite(v)) return "n/a";
  const s = v.toFixed(Math.abs(v) < 10 ? 1 : 0);
  if (+s === 0) return "0.0%";
  return (v > 0 ? "+" : "") + s + "%";
}
// Text for a colour value: "+12%" or "69% buyers".
function fmtMetric(v) {
  if (state.colour !== "demand") return fmtPct(v);
  return v == null || !isFinite(v) ? "–" : Math.round(50 + v / 2) + "% buyers";
}
function cls(v) { return v > 0 ? "up" : v < 0 ? "down" : ""; }
function fmtHours(h) { return h >= 48 && h % 24 === 0 ? h / 24 + " days" : h + "h"; }
function winLabel() { return fmtHours(state.window); }
function fmtAge(h) { return h >= 36 ? (h / 24).toFixed(1).replace(/\.0$/, "") + " days" : h + "h"; }
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }

function buildLegend() {
  const s = state.scale;
  const steps = [-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1].map((f) => f * s);
  if (state.colour === "demand") {
    $("legend").innerHTML = `<span title="Share of open orders from buyers, last 3h">Colour: buyer share</span><span class="lgw">More sellers</span>` +
      steps.map((v) => `<div style="background:${colorFor(v)}">${Math.round(50 + v / 2)}%</div>`).join("") + `<span class="lgw">More buyers</span>`;
    return;
  }
  $("legend").innerHTML = `<span title="Price change compared with the typical item${smoothHours() > 1 ? `, using ${smoothHours()}h medians` : ""}. Click a category title or a striped tile to see every item.">Colour: change vs market, ${winLabel()}</span>` +
    steps.map((v) => `<div style="background:${colorFor(v)}">${v > 0 ? "+" : ""}${Math.round(v)}%</div>`).join("");
}

// ------------------------------------------------------------ categories menu
function allCats() {
  const L = state.data && state.data.leagues[state.league];
  const rows = state.rowsById ? [...state.rowsById.values()] : [];
  const vol = {};
  for (const r of rows) vol[r.cat] = (vol[r.cat] || 0) + (r.vol || 0);
  return Object.keys(vol).sort((a, b) => vol[b] - vol[a]);
}
function buildCatMenu() {
  const off = prefs.hiddenCats || {};
  const cats = allCats();
  $("catlist").innerHTML = cats.map((c) =>
    `<label class="catopt"><input type="checkbox" data-cat="${esc(c)}" ${off[c] ? "" : "checked"}> ${esc(c)}</label>`).join("");
  $("catlist").querySelectorAll("input").forEach((cb) => (cb.onchange = () => {
    prefs.hiddenCats = prefs.hiddenCats || {};
    if (cb.checked) delete prefs.hiddenCats[cb.dataset.cat]; else prefs.hiddenCats[cb.dataset.cat] = 1;
    savePrefs(); render();
  }));
}
function updateCatButton(nOff) {
  const total = allCats().length;
  $("catsum").textContent = nOff ? `Categories ${total - nOff}/${total}` : "Categories";
  $("catmenu").classList.toggle("filtered", nOff > 0);
}

// ----------------------------------------------------------------- controls
function segment(id, key, parse = (v) => v) {
  const el = $(id);
  el.querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      el.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      state[key] = parse(b.dataset.v);
      render();
    };
  });
}

function fillLeagues() {
  const sel = $("league");
  const names = Object.keys(state.data.leagues);
  sel.innerHTML = "";
  for (const name of names) sel.add(new Option(name, name));
  state.defaultLeague = names[0];               // busiest league; links leave it out
  if (!names.includes(state.league)) state.league = names[0];
  sel.value = state.league;
}

async function init() {
  $("foot").textContent =
    "Data: Grinding Gear Games Currency Exchange API (hourly). Not affiliated with or endorsed by Grinding Gear Games.";
  try {
    const res = await fetch("data/market.json", { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    state.data = await res.json();
  } catch (e) {
    $("status").innerHTML = "Couldn't load <code>data/market.json</code>.<br>Start the app with <b>Start Exiled Street.bat</b>.";
    return;
  }
  loadGuides();
  fillLeagues();
  $("league").onchange = (e) => { state.league = e.target.value; state.zoom = null; state.focus = null; render(); buildCatMenu(); };
  let st;
  $("search").oninput = (e) => {
    clearTimeout(st);
    st = setTimeout(() => { state.search = e.target.value; render(); }, 120);
  };
  $("search").onkeydown = (e) => {
    if (e.key === "Escape") { e.stopPropagation(); clearSearch(); $("search").blur(); }
    if (e.key === "Enter") {
      clearTimeout(st); state.search = e.target.value; render();
      if (state.matches && state.matches.length) openDetail(state.matches[0].id);
    }
  };
  addEventListener("keydown", (e) => {               // "/" jumps to the search box
    if (e.key === "/" && document.activeElement !== $("search") && !state.detail) { e.preventDefault(); $("search").focus(); }
  });
  segment("window", "window", Number);
  segment("cur", "currency");
  segment("colour", "colour");
  segment("view", "view");
  wireTable();
  addEventListener("popstate", () => {
    if (skipPop) { skipPop = false; writeHash(); return; }   // our own Back after closing an item
    applyHash();
  });
  // Phones start with fewer tiles (Top 50); the Layout menu still offers 150 / 300 / All.
  if (matchMedia("(max-width: 599px)").matches) {
    const b = $("topn").querySelector("button");
    $("topn").insertAdjacentHTML("afterbegin", '<button data-v="50">Top 50</button>');
    state.topn = 50; b.classList.remove("on"); $("topn").firstElementChild.classList.add("on");
  }
  segment("topn", "topn", Number);
  segment("size", "size");
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.detail) closeDetail();
    else if (state.zoom) { state.zoom = null; state.focus = null; render(); }
  });
  $("detail").onclick = (e) => { if (e.target.id === "detail") closeDetail(); };
  // Phones: the Controls button opens the header's settings.
  $("ctltog").onclick = () => {
    const open = document.querySelector("header").classList.toggle("open");
    $("ctltog").setAttribute("aria-expanded", open);
    $("ctltog").title = open ? "Hide the controls" : "Show the controls";
  };
  // Sidebar show/hide, remembered between visits.
  const applySide = () => { $("side").hidden = prefs.sideHidden; $("sidetog").classList.toggle("on", !prefs.sideHidden);
    $("sidetog").title = prefs.sideHidden ? "Show the sidebar" : "Hide the sidebar"; };
  applySide();
  $("sidetog").onclick = () => { prefs.sideHidden = !prefs.sideHidden; savePrefs(); applySide(); render(); };
  // Close the Layout / Categories menus when clicking elsewhere.
  document.addEventListener("click", (e) => {
    for (const id of ["layout", "catmenu"]) { const m = $(id); if (m.open && !m.contains(e.target)) m.open = false; }
  });
  $("catall").onclick = () => { prefs.hiddenCats = {}; savePrefs(); buildCatMenu(); render(); };
  $("catnone").onclick = () => { prefs.hiddenCats = Object.fromEntries(allCats().map((c) => [c, 1])); savePrefs(); buildCatMenu(); render(); };
  let t; addEventListener("resize", () => { clearTimeout(t); t = setTimeout(render, 120); });
  applyHash();          // also does the first render
  buildCatMenu();
  showFreshness();
  setInterval(showFreshness, 60 * 1000);
  setInterval(reloadData, 5 * 60 * 1000);
}

// "Updated 12 min ago" in the header; orange once the data is over 2 hours old.
function showFreshness() {
  const el = $("fresh");
  if (!el || !state.data) return;
  const hours = state.data.hours;
  const dataEnd = (hours[hours.length - 1] + 3600) * 1000;       // end of the newest hour
  const mins = Math.max(0, Math.round((Date.now() - state.data.generated * 1000) / 60000));
  const ago = mins < 1 ? "just now" : mins < 60 ? `${mins}m ago` : `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
  const stale = Date.now() - dataEnd > 2 * 3600 * 1000;
  el.className = stale ? "stale" : "";
  el.textContent = `Updated ${ago}`;
  el.title = `Prices up to ${new Date(dataEnd).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}. ` +
    (stale ? "The data is more than 2 hours old: is Start Exiled Street.bat still running?" : "New data arrives a few minutes past each hour.");
}

// Guide matches are optional: no file (no YouTube key) just means no guide section.
async function loadGuides() {
  try {
    const res = await fetch("data/guides.json", { cache: "no-store" });
    if (!res.ok) return;
    const g = await res.json();
    if (state.guides && g.generated === state.guides.generated) return;
    state.guides = g;
    if (state.detail) renderDetail();
  } catch (e) { /* none yet */ }
}

// Pick up new hourly data written by fetch.py without a page refresh.
async function reloadData() {
  try {
    const res = await fetch("data/market.json", { cache: "no-store" });
    if (!res.ok) return;
    const fresh = await res.json();
    loadGuides();
    if (fresh.generated === state.data.generated) return;
    state.data = fresh;
    showFreshness();
    fillLeagues();
    render();
    buildCatMenu();
    if (state.detail) renderDetail();
  } catch (e) { /* server not reachable; try again later */ }
}
init();
