#!/usr/bin/env python3
"""Проверки расчёта «если бы бот брал иностранные». Нужен код бота: на сервере — /opt/ib840/venv/bin/python -I test_fpi.py."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fpi  # noqa: E402

RULE = {"score_min": 2, "min_price": 5.0, "min_dv": 1e7, "loo_limit_pct": 0.1, "min_order_usd": 1000, "max_order_usd": 1e5, "allowed_exchanges": ["NYSE", "NASDAQ"]}
PART = {"nyse_family": 0.05, "nasdaq": 0.02, "auction_share_default": 0.008}
EX = {t: "NYSE" for t in ("AAA", "BBB", "CCC", "DDD", "FFF")}
DAY = "2026-12-29"


def row(t, score, mx, o=20.0, c=20.2, dv=5e7, **kw):
    return {"t": t, "score": score, "mx": mx, "dv": dv, "px": 20.0, "prev": None, "lag": 1, "main": True, "o": o, "c": c, "b": 0.01, **kw}


def foreign(t, score, mx, **kw):
    return row(t, score, mx, main=False, fpi=True, **kw)


def day_file(names=("AAA", "BBB", "CCC"), wait=("DDD",), order=None, variant="c100", capital=1e5, **kw):
    lines = [{"t": t, "score": 3, "mx": 9e5 - i * 1e5, "dv": 5e7, "px": 20.0, "exchange": "NYSE", "expected_open_usd": 4e5, "shares": int(min(2e4, capital / 3) // 20)}
             for i, t in enumerate(names)]
    return {"stage": "live", "list": {"list_for": "x"}, "fills": {"1": {}}, "shadow": {"prev": {}},
            "plan": {"variant": variant, "capital": capital, "K": 3, "f": 1 / 3, "lines": lines, "order": order,
                     "skipped": [{"t": t, "why": "за пределом K=3"} for t in wait]},
            "result": {"by_prints": {"lines": [{"t": t, "open": 20.0, "close": 21.0} for t in names], "hedge": {"open": 250.0, "close": 252.5}}}, **kw}


class T(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.rows = [row("AAA", 3, 9e5), row("BBB", 3, 8e5), row("CCC", 3, 7e5), row("DDD", 2, 1e5)]

    def run_day(self, ds, rows, state=None, last=DAY, **doc):
        (self.dir / f"{DAY}.json").write_text(json.dumps(ds), encoding="utf-8")
        return fpi.update(state or {}, {"days": [{"date": "2026-12-28", "entry": DAY, "rows": rows}], **doc}, self.dir, RULE, PART, EX, last)

    def one(self, ds, rows, **kw):
        return self.run_day(ds, rows, **kw)["days"][DAY]

    def test_replaces_last(self):
        d = self.one(day_file(), self.rows + [foreign("FFF", 4, 5e5, o=20.0, c=20.0)])
        self.assertEqual(([t for t, _ in d["in"]], [t for t, _ in d["out"]], d["ev"]), (["FFF"], ["CCC"], 1))
        self.assertAlmostEqual(d["out"][0][1], 2e4 * (0.05 - 0.01), delta=20)       # комиссии — единицы долларов
        self.assertAlmostEqual(d["in"][0][1], -2e4 * 0.01, delta=20)
        self.assertAlmostEqual(d["usd"], d["in"][0][1] - d["out"][0][1], places=2)

    def test_not_in_plan_and_free_place(self):
        self.assertEqual(self.one(day_file(), self.rows + [foreign("FFF", 2, 5e6)])["in"], [])
        d = self.one(day_file(("AAA",), ()), self.rows[:1] + [foreign("FFF", 2, 5e5)])
        self.assertEqual((len(d["in"]), d["out"]), (1, []))
        for bad in (dict(dv=9e6), dict(px=4.9)):
            self.assertEqual(self.one(day_file(), self.rows + [{**foreign("FFF", 4, 5e5), **bad}])["ev"], 0)

    def test_above_limit_keeps_place(self):
        d = self.one(day_file(), self.rows + [foreign("FFF", 4, 5e5, o=23.0, c=30.0)])
        self.assertEqual((d["in"], [t for t, _ in d["out"]]), ([["FFF", 0.0]], ["CCC"]))

    def test_base_must_match_bot(self):
        ds = day_file()
        ds["plan"]["lines"][1]["shares"] += 1
        self.assertEqual(self.one(ds, self.rows + [foreign("FFF", 4, 5e5)])["why"], "rules")
        ds = day_file()
        ds["plan"]["lines"].reverse()
        self.assertEqual(self.one(ds, self.rows)["why"], "rules")

    def test_not_counted(self):
        f = self.rows + [foreign("FFF", 4, 5e5)]
        self.assertEqual(self.one(day_file(fills={}), f)["why"], "notrade")
        self.assertEqual(self.one(day_file(list=None), f)["why"], "noplan")
        self.assertEqual(self.one(day_file(), self.rows + [foreign("FFF", 4, 5e5, c=None)])["why"], "price")
        self.assertEqual(self.one(day_file(), self.rows + [foreign("ZZZ", 4, 5e5)])["why"], "fields")
        self.assertEqual(self.one(day_file(), f, fpi={"warn": ["x"]})["why"], "flag")
        self.assertEqual(self.run_day(day_file(), f, last="2026-12-28")["days"], {})        # день ещё не в книге

    def test_waits_then_freezes(self):
        a = self.run_day(day_file(), self.rows + [foreign("FFF", 4, 5e5, c=None)])
        b = self.run_day(day_file(), self.rows + [foreign("FFF", 4, 5e5)], state=a)
        self.assertEqual(b["days"][DAY]["ok"], 1)
        self.assertEqual(self.run_day(day_file(), self.rows + [foreign("FFF", 4, 5e5, c=99.0)], state=b), b)

    def test_small_rung_counts_full(self):
        ds = day_file(variant="small", capital=15000.0)
        d = self.one(ds, self.rows + [foreign("FFF", 4, 5e5)])
        self.assertEqual(d["cap"], 1e5)
        self.assertAlmostEqual(d["out"][0][1], 800, delta=20)

    def test_quality_first_in_year_means_nothing(self):
        q = {"order": "fresh", "repeat_from": 4, "repeat_days": 14, "quality": {"on": True, "mult": [0.5, 0.75, 1.0, 1.25, 1.5], "cands": {}}}
        from ib840 import morning as mo
        if not hasattr(mo, "quality_mult"):
            self.skipTest("в этом выпуске бота нет правила качества")
        c = {t: {"lag": 1, "prev": None} for t in ("AAA",)}
        ds = day_file(("AAA",), (), order={**q, "quality": {**q["quality"], "cands": c}})
        line = ds["plan"]["lines"][0]
        cand = mo.Candidate(t="AAA", score=3, mx=9e5, dv=5e7, px=20.0, filing_day="x", prev=None, lag=1, prev_known=True)
        line["shares"] = int(4e5 * .05 * mo.quality_mult(cand, q["quality"]["mult"]) // 20)
        r = self.one(ds, self.rows[:1] + [foreign("FFF", 3, 5e5)])
        same = self.one(ds, self.rows[:1] + [foreign("FFF", 3, 5e5, prev=200)])
        self.assertEqual(r.get("ok"), 1, r)
        self.assertEqual(r["in"], same["in"])
        self.assertEqual(self.one(ds, self.rows[:1] + [foreign("FFF", 3, 5e5, lag=None)])["why"], "fields")

    def test_block(self):
        self.assertIsNone(fpi.block({}))
        st = {"days": {"a": {"d": "a", "ok": 1, "ev": 0}, "b": {"d": "b", "ok": 1, "ev": 2, "in": [["X", 5.0]], "out": [["Y", -3.0]], "usd": 8.0}, "c": {"d": "c", "why": "price"}}}
        b = fpi.block(st)
        self.assertEqual((b["n"], b["ev"], b["in"], b["out"], b["inUsd"], b["outUsd"], b["usd"], b["miss"], b["upTo"]), (2, 2, 1, 1, 5.0, -3.0, 8.0, ["c"], "b"))
        self.assertEqual(b, fpi.block(st))


if __name__ == "__main__":
    unittest.main()
