# Exiled Street (prototype)

A Finviz-style market map of the Path of Exile 2 Currency Exchange.

- **Tile size**: value traded (in Exalted) over the chosen window, √-scaled by default
- **Colour by**: *Market* = price change over 1h / 6h / 24h / 3d / 7d compared with the whole market
  (removes Exalted inflation); *Demand* = share of open orders from buyers (green = more buyers).
  The Demand sidebar lists Most wanted / Most offered, Pressure building, Demand up but price flat,
  Price up but demand fading, and Supply drying up.
- **Currency**: show prices in Auto (ex, Divine once worth 1+ Divine), Exalted, Divine or Chaos.
- **Smoothing**: changes compare 1–6 hour medians, so one mispriced trade can't paint a tile
- **Categories** menu: tick which categories appear on the map, in the sidebar and in search.
  When any are hidden the button turns gold with a count (e.g. "Categories 11/14") and a
  "Hiding N categories · Show all" line appears above the map. Remembered between visits.
- **Layout** menu (the sliders button): *Show* top 150 / 300 / all most-traded items (the rest
  fold into a striped "+N more" tile per category; click it, or a category title, to see
  everything) and *Size by* √ Volume / Volume / Equal
- **Icons**: only Currency tiles show item icons on the map; other tiles are text only. Items
  GGG has no icon for get a faint generated placeholder in the sidebar, tooltip and detail view.
- **Sidebar**: market summary, top gainers / losers, volume spikes, choppy items, category
  moves. Each section folds open/closed, and the button at the top right hides the whole
  sidebar; both are remembered.
- **Tooltip**: hover a tile for price, change, activity and a 2-day sparkline
  (shaded = the "Change over" window)
- **Detail view**: click any tile for its full history, with chart tabs for Price, Volume,
  Listed and Buyers, a 24h / 3 days / 7 days range, and "Adjust for market" (on by default)
  to remove the Exalted Orb's own moves. Below: changes over 1h–7d, activity, and what it
  trades against. Ctrl+click a tile to open it on poe2db.
- **Exchange gaps** (sidebar): items that cost noticeably less (8%+) when paid with one
  currency than another over the last 6 hours, e.g. "Chaos → Ex" = cheaper bought with Chaos,
  worth more sold for Exalted. Each side needs real trading (150+ ex). Hover a row for both
  prices; the detail view's "Traded against" column shows the price through each currency.
  A hint from hourly data, not a guarantee: the gap may already be gone in game.
- **Smaller screens**: under 1200px the header splits into two rows; under 900px (tablets) the
  page scrolls with the sidebar under the map; under 600px (phones) the settings open from a
  **Controls** button, the map starts at Top 50, and tapping a tile opens its detail view.
- **Keyboard**: `/` jumps to search, Enter opens the top match, Esc closes the detail view
  or zooms back out
- **Stability**: how much the price bounces back and forth hour to hour over 24h (Stable / Normal /
  Choppy, steady trends don't count), plus the price band most hours traded in; "Most choppy" list
- **Thin markets**: items with under 600 ex listed are tagged "thin" and left out of the movers lists
- **Groups**: GGG's trade categories (Currency, Runes, Ritual/Omens, Essences, …)
- **Freshness**: the footer shows when prices were last updated and warns if the data is stale

## Run

Double-click **Start Exiled Street.bat**. It opens the map in your browser and keeps
the data updated every hour; close its window to stop.

Or by hand:

```
python fetch.py            # downloads the last 7 days of hourly digests -> data/market.json
python -m http.server 8765 # then open http://127.0.0.1:8765
```

`python fetch.py --watch` keeps it updated (new digest each hour). No packages needed.

## Online version (GitHub Pages)

`.github/workflows/update.yml` runs every hour on GitHub: it downloads the newest hour from GGG
(saved hours are kept in the Actions cache, so only new hours are fetched), rebuilds
`data/market.json` and publishes `index.html`, `app.js` and the data to GitHub Pages.
The `data/` folder itself is not in the repository. YouTube guides are off online.
To update by hand: Actions tab > "Update prices and publish" > Run workflow.

## Possibly related YouTube guides (optional)

Each hourly update can look for YouTube build guides that might explain the biggest spikes:
videos that mention the item and were posted in the 3 days before the spike began. They show
up in the item's detail view under "Possibly related guides" (and the tooltip says when one
was found). These are matches by name and timing, not proof.

It needs a free YouTube Data API key:

1. Go to https://console.cloud.google.com/ and create a project (any name).
2. In "APIs & Services" > "Library", search for **YouTube Data API v3** and click **Enable**.
3. In "APIs & Services" > "Credentials", click **Create credentials** > **API key**.
4. Optional but recommended: edit the key and under "API restrictions" pick
   "Restrict key" > YouTube Data API v3.
5. Paste the key into a file named `youtube_key.txt` in this folder (just the key, one line).
6. Restart **Start Exiled Street.bat**. To try it right away: `python guides.py`.

The key stays on your computer: the local server refuses to serve `.txt` files. YouTube
allows 100 searches a day per key; Exiled Street uses at most 6 per hour and 90 per day,
and doesn't search the same spike again for 20 hours. Without a key this feature just stays off.

## Data

- Prices: GGG's official public Currency Exchange API,
  `GET https://web.poecdn.com/api/currency-exchange/poe2/<hour>` (no login needed).
  Hourly digests only; the current hour is never available, so the map lags ~1h.
- An item's hourly price = units-weighted median of its markets against Exalted, Divine and
  Chaos (`volume_traded` ratios), converted to Exalted. One-hour spikes that revert the next
  hour (a stray mispriced trade) are dropped.
- Per-currency prices (for exchange gaps): the same median, but kept separately for trades
  against Exalted, Divine and Chaos. Recorded from summary v3 on; older saved hours are still
  used for everything else and are never downloaded again.
- Depth = currency listed on both sides (`lowest_stock` / `highest_stock`), valued in Exalted.
- `--hours N` sets how much history to keep (default 168, up to 720).
- Names: community RePoE export (maps `Metadata/...` ids to names).
  Icons and categories: GGG's `api/trade2/data/static`.
- Set `POE_USER_AGENT` to `OAuth yourapp/1.0 (contact: you@example.com)` before running publicly,
  as GGG's developer docs require.

This product isn't affiliated with or endorsed by Grinding Gear Games in any way.
