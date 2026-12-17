"""Tests for fetch.py (the hourly data job) and run.py (the local server).

Run:  python -m unittest discover tests
No network: every test uses made-up exchange data.
"""
import http.server
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import fetch  # noqa: E402

EX, DIV, CH = fetch.EX, fetch.DIV, fetch.CHAOS
FILLER = 160  # enough markets that the test league isn't skipped as "tiny"


def market(league, a, b, va, vb, stock_a=10, stock_b=10):
    return {"league": league, "market_pair": [a, b], "volume_traded": {a: va, b: vb},
            "lowest_stock": {a: stock_a, b: stock_b}, "highest_stock": {a: stock_a, b: stock_b}}


def hour(league="L", div_ex=200, ch_ex=10, extra=()):
    """One hourly digest: Divine = div_ex ex, Chaos = ch_ex ex, plus filler and extra markets."""
    ms = [market(league, DIV, EX, 10, 10 * div_ex), market(league, CH, EX, 100, 100 * ch_ex),
          market(league, DIV, CH, 10, 10 * div_ex / ch_ex)]
    ms += [market(league, f"Filler{i}", EX, 1, 1) for i in range(FILLER)]
    ms += list(extra)
    return {"markets": ms}


class WeightedMedian(unittest.TestCase):
    def test_middle_by_weight(self):
        self.assertEqual(fetch.weighted_median([(1, 1), (2, 1), (3, 1)]), 2)

    def test_heavy_weight_wins(self):
        self.assertEqual(fetch.weighted_median([(1, 1), (5, 10), (9, 1)]), 5)

    def test_zero_weights_ignored(self):
        self.assertEqual(fetch.weighted_median([(100, 0), (4, 3)]), 4)

    def test_empty(self):
        self.assertIsNone(fetch.weighted_median([]))


class CoreRates(unittest.TestCase):
    def test_direct_rates(self):
        r = fetch.core_rates(hour(div_ex=250, ch_ex=12)["markets"])
        self.assertAlmostEqual(r[DIV], 250)
        self.assertAlmostEqual(r[CH], 12)
        self.assertEqual(r[EX], 1.0)

    def test_chaos_via_divine_when_no_direct_market(self):
        ms = [m for m in hour(div_ex=200, ch_ex=10)["markets"] if set(m["market_pair"]) != {CH, EX}]
        self.assertAlmostEqual(fetch.core_rates(ms)[CH], 10)

    def test_no_divine_means_no_rates(self):
        self.assertIsNone(fetch.core_rates([market("L", CH, EX, 1, 10)]))


class SummariseHour(unittest.TestCase):
    def test_item_price_in_exalted(self):
        s = fetch.summarise_hour(hour(extra=[market("L", "Orb", EX, 10, 50)]))
        row = s["leagues"]["L"]["Orb"]
        self.assertEqual(row[0], 5.0)          # 50 ex for 10 orbs
        self.assertEqual(row[1], 10)           # units traded
        self.assertEqual(row[4:8], [10, 0, 0, 0])

    def test_price_paid_in_chaos_is_converted(self):
        s = fetch.summarise_hour(hour(ch_ex=10, extra=[market("L", "Orb", CH, 10, 3)]))
        self.assertAlmostEqual(s["leagues"]["L"]["Orb"][0], 3.0)   # 0.3 chaos = 3 ex

    def test_cheap_item_uses_the_currency_most_units_traded_in(self):
        # Paying with Divine rounds up (can't pay a fraction); most units trade for Exalted.
        s = fetch.summarise_hour(hour(div_ex=200, extra=[market("L", "Orb", EX, 1000, 1200),
                                                         market("L", "Orb", DIV, 50, 1)]))
        self.assertAlmostEqual(s["leagues"]["L"]["Orb"][0], 1.2)

    def test_tiny_and_excluded_leagues_are_skipped(self):
        tiny = {"markets": [market("Tiny", DIV, EX, 1, 200), market("Tiny", "Orb", EX, 1, 5)]}
        self.assertEqual(fetch.summarise_hour(tiny)["leagues"], {})
        ea = hour(league="Early Access")
        self.assertEqual(fetch.summarise_hour(ea)["leagues"], {})


class CleanSpikes(unittest.TestCase):
    def test_one_hour_spike_is_dropped(self):
        p, fill = fetch.clean_spikes([10, 10, 100, 10, 10], [1] * 5)
        self.assertIsNone(p[2])
        self.assertAlmostEqual(fill[2], 10)

    def test_real_move_is_kept(self):
        p, _ = fetch.clean_spikes([10, 10, 40, 40, 40], [1] * 5)
        self.assertEqual(p, [10, 10, 40, 40, 40])


class LoadSummary(unittest.TestCase):
    def test_versions(self):
        d = tempfile.mkdtemp()
        try:
            for v in (1, 2, 3):
                with open(os.path.join(d, f"{v}.json"), "w") as f:
                    json.dump({"v": v, "leagues": {}}, f)
            self.assertIsNone(fetch.load_summary(os.path.join(d, "1.json")))
            self.assertIsNotNone(fetch.load_summary(os.path.join(d, "2.json")))
            self.assertIsNotNone(fetch.load_summary(os.path.join(d, "3.json")))
            self.assertIsNone(fetch.load_summary(os.path.join(d, "missing.json")))
        finally:
            shutil.rmtree(d)


class BuildMarketJson(unittest.TestCase):
    """Writes made-up hourly summaries to a temp folder and builds market.json from them."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.old = fetch.DATA, fetch.HOURS_DIR
        fetch.DATA = self.dir
        fetch.HOURS_DIR = os.path.join(self.dir, "hours")
        os.makedirs(fetch.HOURS_DIR)

    def tearDown(self):
        fetch.DATA, fetch.HOURS_DIR = self.old
        shutil.rmtree(self.dir)

    def write_hours(self, digests, start=3600 * 1000):
        for i, digest in enumerate(digests):
            with open(os.path.join(fetch.HOURS_DIR, f"{start + i * 3600}.json"), "w") as f:
                json.dump(fetch.summarise_hour(digest), f)
        return start

    def build(self, start):
        fetch.build_market_json(start, lambda it: {"name": it, "cat": "Currency", "icon": ""})
        with open(os.path.join(self.dir, "market.json"), encoding="utf-8") as f:
            return json.load(f)

    def test_item_series(self):
        digests = [hour(extra=[market("L", "Orb", EX, 10, 10 * (5 + i))]) for i in range(10)]
        out = self.build(self.write_hours(digests))
        orb = next(r for r in out["leagues"]["L"]["items"] if r["id"] == "Orb")
        self.assertEqual(len(out["hours"]), 10)
        self.assertEqual(orb["p"][0], 5.0)
        self.assertEqual(orb["p"][-1], 14.0)
        self.assertEqual(orb["n"][-1], 10)
        self.assertEqual(orb["v"][-1], 140)                # 10 orbs x 14 ex
        self.assertEqual(len(out["leagues"]["L"]["divine"]), 10)

    def test_new_league_becomes_default_within_hours(self):
        # Old league trades for 40 hours; a new, busier league launches 4 hours before the end.
        def both(i):
            d = hour(league="Old", extra=[market("Old", f"O{k}", EX, 1, 2) for k in range(20)])
            if i >= 36:
                d["markets"] += hour(league="New", extra=[market("New", f"N{k}", EX, 1, 2) for k in range(60)])["markets"]
            return d
        out = self.build(self.write_hours([both(i) for i in range(40)]))
        self.assertEqual(list(out["leagues"])[0], "New")
        self.assertIn("Old", out["leagues"])

    def test_league_that_stopped_trading_is_dropped(self):
        digests = [hour(league="Gone") for _ in range(5)] + [hour(league="L") for _ in range(10)]
        out = self.build(self.write_hours(digests))
        self.assertEqual(list(out["leagues"]), ["L"])


class LocalServer(unittest.TestCase):
    """run.py must never hand out the YouTube key or the code files."""

    def test_private_files_are_refused(self):
        import functools
        import run
        d = tempfile.mkdtemp()
        try:
            for name in ("youtube_key.txt", "index.html", "fetch.py"):
                with open(os.path.join(d, name), "w") as f:
                    f.write("secret" if name.endswith(".txt") else "ok")
            os.makedirs(os.path.join(d, "data"))
            handler = functools.partial(run.QuietHandler, directory=d)
            srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{srv.server_address[1]}/"

            def status(path):
                try:
                    with urllib.request.urlopen(base + path) as r:
                        return r.status
                except urllib.error.HTTPError as e:
                    e.close()
                    return e.code
            try:
                self.assertEqual(status("index.html"), 200)
                self.assertEqual(status("youtube_key.txt"), 404)
                self.assertEqual(status("YOUTUBE_KEY.TXT"), 404)
                self.assertEqual(status("youtube_key.txt?x=1"), 404)
                self.assertEqual(status("fetch.py"), 404)
                self.assertEqual(status("data/guides.json"), 204)   # no guides yet: empty, not an error
            finally:
                srv.shutdown()
                srv.server_close()
        finally:
            shutil.rmtree(d)


if __name__ == "__main__":
    unittest.main()
