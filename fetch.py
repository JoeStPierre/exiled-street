"""
Fetch PoE2 Currency Exchange history from GGG's official public API and
build data/market.json for the treemap front end.

  python fetch.py                 # last 7 days, then exit
  python fetch.py --hours 336     # more history (up to 30 days are kept)
  python fetch.py --watch         # keep running, refresh every hour

Only the standard library is used. Hourly digests are summarised and cached
in data/hours/, so re-runs only download hours that are new.

Prices come from GGG:  GET https://web.poecdn.com/api/currency-exchange/poe2/<hour>
Names / icons / categories come from GGG's trade2 static data, joined to the
exchange's metadata ids via the community RePoE export (names only).
"""
import argparse
import base64
import json
import os
import re
import sys
import time
import urllib.request
from collections import defaultdict

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
HOURS_DIR = os.path.join(DATA, "hours")

# GGG asks for this User-Agent shape. Put your own app name / contact here.
USER_AGENT = os.environ.get(
    "POE_USER_AGENT", "OAuth exiled-street/0.1 (contact: set-POE_USER_AGENT) prototype"
)

CX_URL = "https://web.poecdn.com/api/currency-exchange/poe2"
STATIC_URL = "https://www.pathofexile.com/api/trade2/data/static"
REPOE_URL = "https://repoe-fork.github.io/poe2/base_items.json"
IMG_HOST = "https://web.poecdn.com"

EX = "Metadata/Items/Currency/CurrencyAddModToRare"   # Exalted Orb (unit of account)
DIV = "Metadata/Items/Currency/CurrencyModValues"     # Divine Orb
CHAOS = "Metadata/Items/Currency/CurrencyRerollRare"  # Chaos Orb
BASES = (EX, DIV, CHAOS)

MIN_LEAGUE_MARKETS = 150  # skip tiny private leagues
EXCLUDED_LEAGUES = {"Early Access"}  # leagues we never keep


# --------------------------------------------------------------------- http
_next_allowed = 0.0


def http_get(url, retries=4):
    """GET with GGG rate-limit headers respected."""
    global _next_allowed
    for attempt in range(retries):
        wait = _next_allowed - time.time()
        if wait > 0:
            time.sleep(wait)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                _pace_from_headers(r.headers)
                return json.loads(body)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                retry = int(e.headers.get("Retry-After", "60"))
                print(f"  rate limited, waiting {retry}s", flush=True)
                time.sleep(retry + 1)
                continue
            raise
        except (urllib.error.URLError, TimeoutError) as e:
            print(f"  network error ({e}), retrying", flush=True)
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"giving up on {url}")


def _pace_from_headers(h):
    """Spread requests so we stay under the tightest advertised rule."""
    global _next_allowed
    gap = 1.0
    for rule in (h.get("X-Rate-Limit-Rules") or "").split(","):
        rule = rule.strip()
        limits = h.get(f"X-Rate-Limit-{rule}") if rule else None
        if not limits:
            continue
        for part in limits.split(","):
            try:
                mx, period, _penalty = (int(x) for x in part.split(":"))
                gap = max(gap, period / max(mx, 1) * 1.1)
            except ValueError:
                pass
    _next_allowed = time.time() + gap


# ------------------------------------------------------------- item catalog
def camel_name(meta_id):
    tail = meta_id.rsplit("/", 1)[-1]
    tail = re.sub(r"^(Currency)", "", tail)
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", " ", tail).strip() or tail


def fallback_category(meta_id):
    p = meta_id.lower()
    rules = [
        ("/gem/", "Lineage Support Gems"), ("gemuncut", "Uncut Gems"), ("/gems/", "Uncut Gems"),
        ("omen", "Ritual"), ("essence", "Essences"), ("/soulcores/rune", "Runes"),
        ("/soulcores/talisman", "Runes"), ("/soulcores/", "Runes"), ("expedition", "Expedition"),
        ("distilledemotion", "Delirium"), ("breach", "Breach"), ("abyss", "Abyssal Bones"),
        ("verisium", "Verisium"), ("conquerors", "Forgemarks & Bloodmarks"),
        ("mapfragments", "Fragments"), ("pinnacle", "Fragments"), ("incursion", "Vaal"),
        ("/currency/", "Currency"),
    ]
    for needle, cat in rules:
        if needle in p:
            return cat
    return "Other"


def load_catalog(refresh=False):
    path = os.path.join(DATA, "catalog_src.json")
    if os.path.exists(path) and not refresh and time.time() - os.path.getmtime(path) < 86400 * 3:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    print("Downloading item names / icons ...", flush=True)
    static = http_get(STATIC_URL)
    try:
        req = urllib.request.Request(REPOE_URL, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=120) as r:
            repoe = json.loads(r.read())
        repoe = {
            k: {"name": v.get("name"), "art": ((v.get("visual_identity") or {}).get("dds_file") or "")}
            for k, v in repoe.items()
        }
    except Exception as e:  # names are nice-to-have
        print(f"  RePoE names unavailable ({e}); using id-derived names", flush=True)
        repoe = {}
    src = {"static": static, "repoe": repoe}
    os.makedirs(DATA, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(src, f)
    return src


def build_resolver(src):
    by_name, by_art = {}, {}
    for cat in src["static"]["result"]:
        label = cat.get("label") or cat["id"]
        for e in cat["entries"]:
            info = {"cat": label, "icon": IMG_HOST + e["image"] if e.get("image") else None, "name": e["text"]}
            by_name.setdefault(e["text"].lower(), info)
            m = re.search(r"/gen/image/([^/]+)/", e.get("image") or "")
            if m:
                try:
                    blob = m.group(1)
                    meta = json.loads(base64.urlsafe_b64decode(blob + "=" * (-len(blob) % 4)))
                    by_art.setdefault(meta[2]["f"].lower(), info)
                except Exception:
                    pass
    repoe = src["repoe"]

    def resolve(meta_id):
        r = repoe.get(meta_id) or {}
        name = r.get("name") or camel_name(meta_id)
        art = r.get("art", "").lower().removeprefix("art/").removesuffix(".dds")
        hit = by_name.get(name.lower()) or (by_art.get(art) if art else None)
        return {
            "name": name,
            "cat": hit["cat"] if hit else fallback_category(meta_id),
            "icon": hit["icon"] if hit else None,
        }

    return resolve


# ---------------------------------------------------------- hour summaries
SUMMARY_VERSION = 3
ACCEPTED_VERSIONS = (2, 3)   # v2 hours (no per-currency prices) are still used, never re-downloaded
# Per item per hour (summary v3):
#   [price_ex, units, sell_depth_units, buy_depth_ex, u_ex, u_div, u_chaos, u_other, [px_ex, px_div, px_chaos]]
# price_ex     robust price: units-weighted median of its markets vs Ex / Divine / Chaos
# units        units traded vs Ex / Divine / Chaos
# sell_depth   units listed for sale in those markets (mean of the hour's low/high stock)
# buy_depth_ex Ex value of the currency listed to buy it
# u_*          units traded per counter-currency (other = vs non-base items)
# px_*         (v3) the item's price in Ex when paid with Exalted / Divine / Chaos (0 = no trades)


def weighted_median(pairs):
    pairs = sorted(p for p in pairs if p[1] > 0)
    total = sum(w for _, w in pairs)
    acc = 0.0
    for v, w in pairs:
        acc += w
        if acc >= total / 2:
            return v
    return None


def stock(m, key):
    lo = (m.get("lowest_stock") or {}).get(key, 0) or 0
    hi = (m.get("highest_stock") or {}).get(key, 0) or 0
    return (lo + hi) / 2


def summarise_hour(raw):
    by_league = defaultdict(list)
    for m in raw["markets"]:
        by_league[m["league"]].append(m)

    out = {}
    for league, markets in by_league.items():
        if len(markets) < MIN_LEAGUE_MARKETS or league in EXCLUDED_LEAGUES:
            continue
        rates = core_rates(markets)
        if not rates:
            continue
        prices = defaultdict(list)                      # item -> [(price_ex, units)]
        via = defaultdict(lambda: ([], [], []))         # item -> per base currency [(price_ex, units)]
        units = defaultdict(lambda: [0, 0, 0, 0])       # item -> units vs ex/div/chaos/other
        sell = defaultdict(float)
        buy = defaultdict(float)
        for m in markets:
            a, b = m["market_pair"]
            vol = m["volume_traded"]
            for item, other in ((a, b), (b, a)):
                vi, vo = vol.get(item, 0), vol.get(other, 0)
                if other in rates:
                    units[item][BASES.index(other)] += vi
                    sell[item] += stock(m, item)
                    buy[item] += stock(m, other) * rates[other]
                    if vi > 0 and vo > 0:
                        prices[item].append((vo * rates[other] / vi, vi))
                        via[item][BASES.index(other)].append((vo * rates[other] / vi, vi))
                else:
                    units[item][3] += vi
        res = {}
        for item in set(prices) | {EX}:
            if item in (EX, DIV, CHAOS):
                price = rates.get(item)            # measured directly from base markets
            else:
                price = weighted_median(prices[item])
            if not price:
                continue
            u = units[item]
            px = [0, 0, 0] if item in BASES else [sig(weighted_median(v) or 0) for v in via[item]]
            res[item] = [sig(price), sum(u) if item == EX else sum(u[:3]), round(sell[item]), round(buy[item]), *u, px]
        out[league] = res
    return {"v": SUMMARY_VERSION, "leagues": out}


def sig(x, digits=5):
    return float(f"{x:.{digits}g}")


def core_rates(markets):
    """Ex value of Ex / Divine / Chaos from their direct markets (volume ratio)."""
    direct = {}
    for m in markets:
        pair = set(m["market_pair"])
        if pair <= set(BASES):
            a, b = m["market_pair"]
            va, vb = m["volume_traded"].get(a, 0), m["volume_traded"].get(b, 0)
            if va > 0 and vb > 0:
                direct[(a, b)] = vb / va  # price of a in b
                direct[(b, a)] = va / vb
    rates = {EX: 1.0}
    if (DIV, EX) in direct:
        rates[DIV] = direct[(DIV, EX)]
    if (CHAOS, EX) in direct:
        rates[CHAOS] = direct[(CHAOS, EX)]
    elif (CHAOS, DIV) in direct and DIV in rates:
        rates[CHAOS] = direct[(CHAOS, DIV)] * rates[DIV]
    if DIV not in rates and (DIV, CHAOS) in direct and CHAOS in rates:
        rates[DIV] = direct[(DIV, CHAOS)] * rates[CHAOS]
    return rates if DIV in rates else None


def load_summary(path):
    try:
        with open(path, encoding="utf-8") as f:
            s = json.load(f)
        return s if isinstance(s, dict) and s.get("v") in ACCEPTED_VERSIONS else None
    except (OSError, ValueError):
        return None


def sync_hours(hours):
    os.makedirs(HOURS_DIR, exist_ok=True)
    now_hour = int(time.time()) // 3600 * 3600
    start = now_hour - hours * 3600
    todo = [h for h in range(start, now_hour, 3600)
            if not load_summary(os.path.join(HOURS_DIR, f"{h}.json"))]
    if len(todo) > 3:
        print(f"Downloading {len(todo)} hours of exchange history ...", flush=True)
    for n, hid in enumerate(todo, 1):
        if len(todo) > 3 and (n == 1 or n % 12 == 0 or n == len(todo)):
            print(f"  {n}/{len(todo)}  ({time.strftime('%Y-%m-%d %H:00 UTC', time.gmtime(hid))})", flush=True)
        raw = http_get(f"{CX_URL}/{hid}")
        if raw.get("next_change_id", hid) <= hid:
            print("  reached the end of the stream (current hour not published yet)")
            break
        with open(os.path.join(HOURS_DIR, f"{hid}.json"), "w", encoding="utf-8") as f:
            json.dump(summarise_hour(raw), f, separators=(",", ":"))
    for fn in os.listdir(HOURS_DIR):                   # keep at most 30 days on disk
        if fn.endswith(".json") and int(fn[:-5]) < now_hour - 30 * 86400:
            os.remove(os.path.join(HOURS_DIR, fn))
    return start


def clean_spikes(p, u):
    """Drop one-hour price spikes that revert the next hour (a stray mispriced trade).
    Returns the cleaned price list; hours dropped get the neighbours' price for volume."""
    orig = list(p)
    p = list(p)
    fill = [None] * len(p)
    valid = [i for i, x in enumerate(orig) if x]
    for k in range(1, len(valid) - 1):
        i, j, l = valid[k], valid[k - 1], valid[k + 1]
        if i - j > 3 or l - i > 3:
            continue
        lo, hi = min(orig[j], orig[l]), max(orig[j], orig[l])
        if orig[i] > 3 * hi or orig[i] < lo / 3:
            fill[i] = (orig[j] * orig[l]) ** 0.5
            p[i] = None
    return p, fill


def build_market_json(start, resolve):
    hour_ids = sorted(
        int(fn[:-5]) for fn in os.listdir(HOURS_DIR) if fn.endswith(".json") and int(fn[:-5]) >= start
    )
    summaries = {}
    for h in hour_ids:
        s = load_summary(os.path.join(HOURS_DIR, f"{h}.json"))
        summaries[h] = s["leagues"] if s else {}

    leagues = defaultdict(int)
    for s in summaries.values():
        for lg, items in s.items():
            leagues[lg] += len(items)

    out = {"generated": int(time.time()), "hours": hour_ids, "leagues": {}}
    last24 = hour_ids[-24:]
    last6 = hour_ids[-6:]
    # Only leagues that are still trading (data in the last 6 hours), biggest first.
    recent = set()
    for h in hour_ids[-6:]:
        recent.update(summaries[h])
    for lg in sorted((l for l in leagues if l in recent and l not in EXCLUDED_LEAGUES), key=lambda k: -leagues[k]):
        items = set()
        for s in summaries.values():
            items.update(s.get(lg, {}))
        rows = []
        for it in items:
            recs = [summaries[h].get(lg, {}).get(it) for h in hour_ids]
            p_raw = [r[0] if r else None for r in recs]
            u = [r[1] if r else 0 for r in recs]
            if not any(u):
                continue
            p, fill = clean_spikes(p_raw, u) if it not in (EX, DIV, CHAOS) else (p_raw, [None] * len(p_raw))
            ref = [p[i] or fill[i] or p_raw[i] or 0 for i in range(len(p))]
            v = [round(u[i] * ref[i]) for i in range(len(p))]
            ds = [round(recs[i][2] * ref[i]) if recs[i] else 0 for i in range(len(p))]
            db = [recs[i][3] if recs[i] else 0 for i in range(len(p))]
            pairs = [0, 0, 0, 0]
            for h in last24:
                r = summaries[h].get(lg, {}).get(it)
                if r:
                    pairs = [a + b for a, b in zip(pairs, r[4:8])]
            meta = resolve(it)
            n_traded = [round(x) for x in u]           # number of this item traded each hour
            row = {"id": it, **meta, "p": p, "v": v, "n": n_traded, "ds": ds, "db": db, "pairs": pairs}
            # Price paid through each base currency over the last 6 hours (v3 hours only):
            # [px_ex, px_div, px_chaos, units_ex, units_div, units_chaos].
            if it not in BASES:
                via = ([], [], [])
                for h in last6:
                    r = summaries[h].get(lg, {}).get(it)
                    if r and len(r) > 8:
                        for k in range(3):
                            if r[8][k] and r[4 + k] > 0:
                                via[k].append((r[8][k], r[4 + k]))
                if sum(1 for x in via if x) >= 2:
                    row["xp"] = [sig(weighted_median(x)) if x else 0 for x in via] + [round(sum(w for _, w in x)) for x in via]
            rows.append(row)
        div = [summaries[h].get(lg, {}).get(DIV, [None])[0] for h in hour_ids]
        xh = sum(1 for h in last6 if any(len(r) > 8 for r in summaries[h].get(lg, {}).values()))
        out["leagues"][lg] = {"divine": div, "items": rows, "xh": xh}   # xh: hours with per-currency prices
    os.makedirs(DATA, exist_ok=True)
    tmp = os.path.join(DATA, "market.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"))
    os.replace(tmp, os.path.join(DATA, "market.json"))
    size = os.path.getsize(os.path.join(DATA, "market.json")) / 1e6
    print(f"Wrote data/market.json ({size:.1f} MB): {len(hour_ids)} hours, leagues: "
          + ", ".join(f"{k} ({len(v['items'])} items)" for k, v in out["leagues"].items()), flush=True)


def run_once(hours):
    resolve = build_resolver(load_catalog())
    start = sync_hours(hours)
    build_market_json(start, resolve)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=int, default=168, help="hours of history (default 168 = 7 days, max 720)")
    ap.add_argument("--watch", action="store_true", help="keep running and refresh every hour")
    args = ap.parse_args()
    run_once(min(args.hours, 720))
    while args.watch:
        # New digests appear shortly after the hour; check 5 minutes past.
        now = time.time()
        sleep = 3600 - (now % 3600) + 300
        print(f"Next refresh in {int(sleep // 60)} min", flush=True)
        time.sleep(sleep)
        try:
            run_once(args.hours)
        except Exception as e:
            print(f"refresh failed: {e}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
