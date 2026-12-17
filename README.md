# Exiled Street

**A live market map of the Path of Exile 2 Currency Exchange.**
See at a glance what's rising, what's falling and what everyone is trading.

**Open it: https://joestpierre.github.io/exiled-street/** (updated every hour)

![Exiled Street market map](docs/screenshot.jpg)

## How to read the map

- **Each tile is an item.** Bigger tiles = more traded (by value) over the chosen time span.
- **Colour = price change compared with the market.** Green went up, red went down, relative to
  the typical item. That removes the Exalted Orb's own ups and downs, so a tile only lights up
  when *that item* moved. Switch *Colour by* to **Demand** to colour by who's waiting instead:
  green = more buyers than sellers.
- **Change over** picks the time span: 1 hour to 7 days.
- **Hover** a tile for its price, change, activity and a 2-day chart. **Click** it for the full
  history. **Ctrl+click** opens it on poe2db.
- Items tagged **thin** have very little listed, so a few trades can move their price a lot.

## What else is in there

- **Sidebar:** Divine and Chaos rates, top gainers and losers, volume spikes, the most "choppy"
  prices, and how each category moved. In Demand mode: most wanted, most offered, pressure
  building, supply drying up, and more.
- **Detail view:** price, volume, listed amount and buyer share over time; changes over 1h to
  7 days; stability; liquidity; and which currency people pay with.
- **Currency:** show prices in Exalted, Divine or Chaos, or Auto (switches to Divine once
  something is worth one).
- **Categories:** hide the categories you don't care about. **Layout:** how many items to show
  and how tiles are sized.
- **Search:** type to filter (`/` jumps to the search box, Enter opens the top match).
- **Table view:** switch from Map to Table to see every item in a list: price, change over 1h,
  24h and 7d, amount traded, activity, listed value, buyer share and stability. Click a column
  to sort.
- **Watchlist:** star ☆ an item (in its detail view or in the table) to follow it. Starred items
  show at the top of the sidebar and get a small ★ on the map. Saved in your browser only.
- **Share a view:** the address bar always matches what you're looking at (league, time span,
  currency, search, open item…), so you can copy it, or use **Copy link** in an item's detail view.
- Works on phones and tablets too.

## Where the data comes from

Grinding Gear Games' official, public
[Currency Exchange API](https://www.pathofexile.com/developer/docs), which publishes one summary
per hour. The current hour is never available yet, so the map always lags about an hour behind
the game.

- An item's price is the median of what it traded for against Exalted, Divine and Chaos in that
  hour, converted to Exalted. One-hour spikes that revert the next hour are ignored, and changes
  compare 1 to 6 hour medians, so a single mispriced trade can't paint a tile.
- Prices were checked against [poe.ninja](https://poe.ninja/poe2/economy) in December 2026: 93% of
  the 214 items both sites list were within ±20%.
- Item names come from the community RePoE export; icons and categories from GGG's trade data.

Exiled Street is a fan project. It isn't affiliated with or endorsed by Grinding Gear Games.

---

## For developers

Plain HTML/JavaScript front end (`index.html`, `app.js`) and a Python 3 data job (`fetch.py`)
that uses only the standard library.

### Run it on your own computer

Double-click **Start Exiled Street.bat** (Windows). It downloads the last 7 days, opens the map
in your browser and keeps it updated every hour; close its window to stop. Or by hand:

```
python run.py             # same as the .bat, on any system
python fetch.py           # just download -> data/market.json
python fetch.py --watch   # keep updating every hour
python fetch.py --hours 336   # more history (up to 720)
```

### Tests

```
python -m unittest discover tests
node --test tests/app.test.mjs
```

They also run before every publish: if a change breaks them, the live site keeps its last good
version.

### The online version

`.github/workflows/update.yml` runs every hour on GitHub. It runs the tests, downloads the new
hour from GGG (saved hours are kept in the Actions cache, so only new hours are fetched), rebuilds
`data/market.json` and publishes the site to GitHub Pages. The `data/` folder is not in the
repository. To update by hand: Actions tab > "Update prices and publish" > Run workflow.

GGG asks tools to identify themselves: the job sends
`OAuth exiled-street/1.0 (contact: <repository link>)`. When running your own copy publicly, set
`POE_USER_AGENT` to your own app name and contact.

### Optional: related YouTube guides (local version only)

Each hourly update can look for YouTube build guides that might explain the biggest price spikes:
videos that mention the item and were posted in the 3 days before the spike began. They show up
in the item's detail view. These are matches by name and timing, not proof. It's off on the
public site.

It needs a free YouTube Data API key:

1. Go to https://console.cloud.google.com/ and create a project (any name).
2. In "APIs & Services" > "Library", search for **YouTube Data API v3** and click **Enable**.
3. In "APIs & Services" > "Credentials", click **Create credentials** > **API key**.
4. Optional but recommended: edit the key and under "API restrictions" pick
   "Restrict key" > YouTube Data API v3.
5. Paste the key into a file named `youtube_key.txt` in this folder (just the key, one line).
6. Restart **Start Exiled Street.bat**. To try it right away: `python guides.py`.

The key stays on your computer: it's never committed (see `.gitignore`) and the local server
refuses to serve `.txt` files. YouTube allows 100 searches a day per key; Exiled Street uses at
most 6 per hour and 90 per day.

## License

[MIT](LICENSE): free to use, change and share, with the copyright notice kept.
