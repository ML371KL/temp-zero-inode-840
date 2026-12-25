#!/usr/bin/env python3
"""Проверки свода теней: python3 -I test_shadow.py"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import shadow  # noqa: E402


def ds(shares, res, names=("K8",), px=(10.0, 11.0), limit=11.0, **kw):
    line = {"t": "AAA", "shares": shares, "limit": limit}
    return {"plan": {"lines": [line] if shares else []}, "prints": {"AAA": {"open": [px[0], 5], "close": [px[1], 5]}, "IWM": {"open": [100.0, 1], "close": [101.0, 1]}},
            "shadow": {"plans": [{"variant": n, "K": 8, "f": 0.125, "lines": [line]} for n in names]},
            "result": {"shadow": [{"variant": n, "trades": 1, "pnl": res, "missing": []} for n in names]}, **kw}


class T(unittest.TestCase):
    def test_base_is_plan_by_prints(self):
        self.assertEqual(shadow.plan_usd(ds(100, 0), [{"t": "AAA", "shares": 100, "limit": 11.0}]), 90.0)      # +100 на акции, −10 на хедже
        self.assertEqual(shadow.plan_usd(ds(100, 0), [{"t": "AAA", "shares": 100, "limit": 9.0}]), 0.0)         # открылась выше лимита
        self.assertIsNone(shadow.plan_usd(ds(100, 0), [{"t": "ZZZ", "shares": 1, "limit": 9.0}]))
        d = ds(100, 0)
        d["prints"].pop("AAA")
        d["official"] = {"AAA": {"open": 10.0, "close": 11.0}}
        self.assertEqual(shadow.plan_usd(d, d["plan"]["lines"]), 90.0)

    def test_same_days_and_current_variants_only(self):
        b = shadow.block({"1": ds(100, 50.0, ("K8", "old")), "2": ds(100, 70.0, ("K8",)), "3": ds(100, 10.0, ("K8", "new"))})["rows"]
        self.assertEqual([(r["k"], r["n"], r["usd"], r["base"], r["from"]) for r in b], [("K8", 3, 130.0, 270.0, "1"), ("new", 1, 10.0, 90.0, "3")])

    def test_empty_and_missing_days(self):
        e = ds(0, 0)
        e["shadow"]["plans"][0]["lines"] = []
        e["result"] = {}
        m = ds(100, 5.0)
        m["result"]["shadow"][0]["missing"] = ["AAA"]
        self.assertEqual([(r["n"], r["usd"]) for r in shadow.block({"1": ds(100, 50.0), "2": e, "3": m})["rows"]], [(2, 50.0)])
        self.assertIsNone(shadow.block({}))
        self.assertEqual([r["nz"] for r in shadow.block({"1": ds(100, 50.0), "2": e, "3": ds(100, 90.0)})["rows"]], [1])      # план — 90: разошёлся один день
        self.assertIsNone(shadow.block({"1": {"plan": {}}}))

    def test_cut_plan_is_not_compared(self):
        cut = ds(100, 90.0)
        cut["plan"]["capital"], cut["shadow"]["plans"][0]["capital"] = 67000.0, 100000.0
        self.assertEqual([r["n"] for r in shadow.block({"1": ds(100, 90.0), "2": cut})["rows"]], [1])

    def test_rules_change_starts_over(self):
        def d(order, var):
            x = ds(100, 50.0, ("K8",))
            x["plan"].update({"K": 3, "f": 0.3333, "capital": 100000.0, "order": order})
            x["shadow"]["plans"][0].update({"capital": 100000.0, **var})
            return x
        fresh, q = {"order": "fresh"}, {"order": "fresh", "quality": {"on": True}, "strong": {"on": True, "extra": []}}
        same = shadow.block({"1": d(None, {"order": "main"}), "2": d(fresh, fresh)})["rows"][0]
        self.assertEqual((same["from"], same["n"], same["st"]), ("1", 2, 0))                   # очередь сменилась у обоих — отличие прежнее
        new = shadow.block({"1": d(fresh, fresh), "2": d(q, {**fresh, "quality": True}), "3": d({**q, "strong": {"on": False}}, {**fresh, "quality": False})})["rows"][0]
        self.assertEqual((new["from"], new["n"], new["st"]), ("2", 2, 1))                      # у плана места для сильных — счёт заново; день без правила его не рвёт

    def test_day_without_plan_keeps_the_count(self):
        lost = {**ds(100, 50.0), "plan": None}
        self.assertEqual([(r["from"], r["n"]) for r in shadow.block({"1": ds(100, 50.0), "2": lost, "3": ds(100, 50.0)})["rows"]], [("1", 2)])

    def test_plan_is_brought_to_shadow_capital(self):
        x = ds(100, 90.0)
        x["plan"]["capital"], x["shadow"]["plans"][0]["capital"] = 96000.0, 100000.0
        self.assertEqual(shadow.block({"1": x})["rows"][0]["base"], 93.75)
        x["critical"] = ["план нарушает предохранители: заявка больше предела"]
        self.assertIsNone(shadow.block({"1": x}))


if __name__ == "__main__":
    unittest.main()
