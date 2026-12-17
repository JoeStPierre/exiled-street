"""
Find YouTube build guides that might explain market spikes.

For the biggest recent spikes in the main league (volume surges, or prices jumping well
ahead of the market) this searches YouTube for videos that mention the item and were
published shortly before the spike started. Results go to data/guides.json, which the
detail view shows as "Possibly related guides".

  python guides.py            # run once (needs a key, see below)

Needs a YouTube Data API key (free): put it in a file called youtube_key.txt next to this
script, or in the YT_API_KEY environment variable. Without a key this does nothing.

Quota: YouTube allows 100 searches a day per key. We use at most SEARCHES_PER_RUN per
hourly update and DAILY_SEARCH_CAP per day, and reuse earlier results for the same spike.
These are matches by name and timing: a guide posted before a spike is a likely cause,
not a proven one.
"""
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
MARKET = os.path.join(DATA, "market.json")
OUT = os.path.join(DATA, "guides.json")
CACHE = os.path.join(DATA, "guides_cache.json")
KEY_FILE = os.path.join(ROOT, "youtube_key.txt")

API = "https://www.googleapis.com/youtube/v3"
SEARCHES_PER_RUN = 6
DAILY_SEARCH_CAP = 90          # of YouTube's 100/day, leaving a margin
RESEARCH_AFTER_H = 20          # don't search the same spike again within this many hours
MAX_CANDIDATES = 12            # spikes listed per run (searched as budget allows)
LOOKBACK_H = 72                # guides published up to this long before the spike start
AFTER_START_H = 3              # ...or this long after (hourly data blurs the start)

EX = "Metadata/Items/Currency/CurrencyAddModToRare"
DIV = "Metadata/Items/Currency/CurrencyModValues"
CHAOS = "Metadata/Items/Currency/CurrencyRerollRare"
THIN_DEPTH = 600


# ------------------------------------------------------------------ helpers
def load_key():
    key = os.environ.get("YT_API_KEY", "").strip()
    if not key and os.path.exists(KEY_FILE):
        with open(KEY_FILE, encoding="utf-8") as f:
            key = f.read().strip()
    return key or None


def median(xs):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    m = len(xs) // 2
    return xs[m] if len(xs) % 2 else (xs[m - 1] + xs[m]) / 2


def base_name(name):
    """'Uncut Skill Gem (Level 20)' -> 'Uncut Skill Gem'."""
    return re.sub(r"\s*\([^)]*\)", "", name).strip()


def norm(s):
    s = s.lower().replace("’", "'").replace("‘", "'")
    return re.sub(r"\s+", " ", s)


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"))
    os.replace(tmp, path)


# --------------------------------------------------------------- spikes
def find_spikes(market, league):
    """Biggest recent spikes in one league: [(score, item, spike_start_ts, reason)]."""
    hours = market["hours"]
    n = len(hours)
    items = market["leagues"][league]["items"]

    def window_median(series, end, k):
        return median(series[max(0, end - k + 1): end + 1])

    # Typical 24h price change across liquid items (to remove Exalted inflation).
    changes = []
    for it in items:
        if it["id"] in (EX,) or sum(it["v"][-24:]) < 1000:
            continue
        a, b = window_median(it["p"], n - 1, 3), window_median(it["p"], n - 25, 3)
        if a and b:
            changes.append(a / b - 1)
    market_ch = median(changes) or 0.0

    out = []
    for it in items:
        if it["id"] in (EX, DIV, CHAOS):
            continue
        p, v = it["p"], it["v"]
        vol24 = sum(v[-24:])
        if vol24 < 3000:
            continue
        depth = median([(it["ds"][i] or 0) + (it["db"][i] or 0) for i in range(n - 3, n) if p[i]])
        if depth is not None and depth < THIN_DEPTH:
            continue                                   # thin markets are too noisy
        # volume surge: last 6h vs the 3 days before that
        recent = sum(v[-6:]) / 6
        base_v = [x for x in v[-6 - 72:-6] if x]
        base = (sum(base_v) / len(base_v)) if base_v else 0
        vol_ratio = recent / base if base else None
        # price jump vs the market over 24h
        a, b = window_median(p, n - 1, 3), window_median(p, n - 25, 3)
        rel = (a / b) / (1 + market_ch) - 1 if a and b else None

        reasons, score = [], 0.0
        if vol_ratio and vol_ratio >= 2.5 and sum(v[-6:]) >= 2500:
            reasons.append(f"volume {vol_ratio:.1f}x usual")
            score = max(score, math.log(vol_ratio))
        if rel is not None and rel >= 0.35:
            reasons.append(f"price +{rel * 100:.0f}% vs market (24h)")
            score = max(score, math.log(1 + rel) * 1.5)
        if not reasons:
            continue
        out.append((score, it, spike_start(p, v, n, hours, base, b), ", ".join(reasons)))
    out.sort(key=lambda x: -x[0])
    return out[:MAX_CANDIDATES]


def spike_start(p, v, n, hours, base_v, base_p):
    """When the spike began: the first hour of the last 30 whose 3-hour volume or price is
    clearly above the baselines that flagged it (usual hourly volume, price 24h ago)."""
    for i in range(max(2, n - 30), n):
        rv = sum(x or 0 for x in v[i - 2: i + 1]) / 3
        rp = median(p[i - 2: i + 1])
        if (base_v and rv >= 2 * base_v) or (base_p and rp and rp >= 1.25 * base_p):
            return hours[i - 2]          # the 3-hour block starts two hours earlier
    return hours[max(0, n - 24)]


# --------------------------------------------------------------- youtube
class QuotaExceeded(Exception):
    pass


def yt_get(endpoint, params, key):
    url = f"{API}/{endpoint}?" + urllib.parse.urlencode({**params, "key": key})
    req = urllib.request.Request(url, headers={"User-Agent": "exiled-street/0.1"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        if e.code == 403 and ("quota" in body.lower() or "rateLimit" in body):
            raise QuotaExceeded() from None
        # never echo the URL: it contains the key
        raise RuntimeError(f"YouTube API error {e.code}: {body[:200]}") from None


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


def search_guides(item_name, start_ts, key):
    name = base_name(item_name)
    data = yt_get("search", {
        "part": "snippet", "type": "video", "maxResults": 15, "order": "relevance",
        "q": f'"{name}" poe2',
        "publishedAfter": iso(start_ts - LOOKBACK_H * 3600),
        "publishedBefore": iso(start_ts + AFTER_START_H * 3600),
    }, key)
    vids = []
    want = norm(name)
    for r in data.get("items", []):
        vid = (r.get("id") or {}).get("videoId")
        sn = r.get("snippet") or {}
        if not vid:
            continue
        text = norm(sn.get("title", "") + " " + sn.get("description", ""))
        if want not in text:                       # must actually mention the item
            continue
        pub = sn.get("publishedAt", "")
        try:
            pub_ts = int(time.mktime(time.strptime(pub[:19], "%Y-%m-%dT%H:%M:%S"))) - time.timezone
        except ValueError:
            continue
        vids.append({
            "id": vid, "title": sn.get("title", ""), "channel": sn.get("channelTitle", ""),
            "published": pub_ts, "thumb": ((sn.get("thumbnails") or {}).get("medium") or {}).get("url"),
            "inTitle": want in norm(sn.get("title", "")),
        })
    if vids:                                       # view counts: 1 quota unit for up to 50 videos
        stats = yt_get("videos", {"part": "statistics", "id": ",".join(x["id"] for x in vids)}, key)
        views = {s["id"]: int((s.get("statistics") or {}).get("viewCount", 0)) for s in stats.get("items", [])}
        for x in vids:
            x["views"] = views.get(x["id"], 0)
    vids.sort(key=lambda x: (not x["inTitle"], -x.get("views", 0)))
    return vids[:5]


# --------------------------------------------------------------- main
def update(verbose=True):
    key = load_key()
    if not key:
        if verbose:
            print("Guides: no YouTube key (youtube_key.txt), skipping.", flush=True)
        return
    market = load_json(MARKET, None)
    if not market or not market.get("leagues"):
        return
    league = next(iter(market["leagues"]))            # biggest league first
    now = time.time()
    cache = load_json(CACHE, {"searches": [], "items": {}})
    cache["searches"] = [t for t in cache["searches"] if t > now - 86400]
    budget = min(SEARCHES_PER_RUN, DAILY_SEARCH_CAP - len(cache["searches"]))
    status = "ok"

    spikes = find_spikes(market, league)
    for score, it, start, reason in spikes:
        entry = cache["items"].get(it["id"])
        fresh = entry and entry.get("searchedAt", 0) > now - RESEARCH_AFTER_H * 3600 \
            and abs(entry.get("spikeStart", 0) - start) <= 6 * 3600
        if fresh:
            entry.update(reason=reason, score=round(score, 3), seenAt=now)
            continue
        if budget <= 0:
            if status == "ok":
                status = "budget"
            continue
        try:
            vids = search_guides(it["name"], start, key)
        except QuotaExceeded:
            status = "quota"
            budget = 0
            continue
        except Exception as e:                         # network etc.: try again next hour
            print(f"Guides: search failed for {it['name']}: {e}", flush=True)
            continue
        budget -= 1
        cache["searches"].append(now)
        cache["items"][it["id"]] = {
            "name": it["name"], "league": league, "spikeStart": start, "reason": reason,
            "score": round(score, 3), "searchedAt": now, "seenAt": now, "videos": vids,
        }
    # forget spikes not seen for 3 days
    cache["items"] = {k: e for k, e in cache["items"].items() if e.get("seenAt", 0) > now - 3 * 86400}
    save_json(CACHE, cache)
    save_json(OUT, {"generated": int(now), "league": league, "status": status, "items": cache["items"]})
    if verbose:
        found = sum(1 for e in cache["items"].values() if e["videos"])
        print(f"Guides: {len(spikes)} spikes, {found} with possible guides "
              f"({len(cache['searches'])}/{DAILY_SEARCH_CAP} searches used today, status {status}).", flush=True)


if __name__ == "__main__":
    update()
