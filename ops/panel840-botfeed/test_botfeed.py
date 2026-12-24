#!/usr/bin/env python3
"""Проверки читателя книги: python3 -I test_botfeed.py. Каталог бота — временный, сеть и часы не нужны."""
import importlib.util
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

spec = importlib.util.spec_from_file_location("botfeed", Path(__file__).resolve().parent / "botfeed.py")
bf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bf)
NOW = datetime(2026, 12, 24, 15, 0, tzinfo=timezone.utc)          # 10:00 по Нью-Йорку
DAY = "840-20261224-"


def fill(ref, sym, act, qty, px, com=1.0, t="2026-12-24T14:30:00Z"):
    return {"exec_id": f"{ref}{act}{px}", "order_ref": DAY + ref, "symbol": sym, "action": act, "qty": qty, "price": px, "time": t,
            "exchange": "NYSE", "commission": com}


def day_file(phase, fills=(), stage="live", **kw):
    base = {"day": "2026-12-24", "stage": stage, "phase": phase, "account": "U1234567", "fills": {str(i): f for i, f in enumerate(fills)},
            "plan": {"variant": "c100", "capital": 100000.0, "lines": [{"t": "AAA", "score": 3, "shares": 1000}],
                     "skipped": [{"t": "BBB", "why": "за пределом K=3", "score": 2}]}}
    return {**base, **kw}


class T(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.st = Path(tmp.name)
        (self.st / "days").mkdir()
        self.led = {"stopped": None, "require_ok": False, "days": {
            "2026-11-10": {"stage": "paper", "pnl_net": 999.0, "trade_results": []},
            "2026-12-10": {"stage": "live", "pnl_net": 60.0, "commission": 5.0, "trade_results": [self.trade("AAA", 5000.0, 90.0)]},
            "2026-12-15": {"stage": "live", "pnl_net": 2024.73, "commission": 64.9, "trade_results": [self.trade("CCC", 32836.18, -70.59)],
                           "intraday_results": [{**self.trade("LMND", 13479.8, 506.5), "ex": None, "score": 4}]}}}
        self.put("days/2026-12-10.json", {"plan": {"variant": "small", "lines": [{"t": "AAA", "score": 2}]}, "result": {"iwm_ret": 0.01}})
        self.put("days/2026-12-15.json", {"plan": {"variant": "c100", "lines": [{"t": "CCC", "score": 3}]}, "result": {"iwm_ret": -0.0172}})
        self.put("ledger.json", self.led)

    @staticmethod
    def trade(t, notional, net):
        return {"t": t, "qty": 100, "buy": 10.0, "sell": 10.1, "ret": 0.01, "ex": 0.02, "notional": notional, "net_usd": net, "net_pct": net / notional}

    def put(self, name, data):
        (self.st / name).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def today(self, *a, **kw):
        self.put("days/2026-12-24.json", day_file(*a, **kw))
        return self.build()["today"]

    def build(self, now=NOW):
        return bf.build(self.st, now)

    def test_sum_equals_account(self):
        f = self.build()
        self.assertEqual([d["d"] for d in f["days"]], ["2026-12-10", "2026-12-15"])           # бумажный этап не входит
        self.assertEqual(f["cap"], 100000.0)
        self.assertAlmostEqual(sum(d["r"] for d in f["days"]) * f["cap"], 2084.73, places=2)
        for d in f["days"]:
            self.assertAlmostEqual(sum(t["net"] for t in d["tr"]) + d["hedge"], d["r"], places=6)
        self.assertEqual([d["k"] for d in f["days"]], [0.15, 1.0])
        self.assertEqual([t["b"] for t in f["days"][1]["tr"]], [0, 1])
        self.assertIsNone(f["today"])

    def test_nothing_private(self):
        self.today("opened", [fill("AAA-B", "AAA", "BUY", 1000, 20.0), fill("IWM-H", "IWM", "SELL", 77, 260.0)], nlv=110083.81)
        s = json.dumps(self.build())
        for bad in ("U1234567", "110083", "qty", "shares", "exec_id", "order_ref", "nlv"):
            self.assertNotIn(bad, s)

    def test_plan_hidden_before_open(self):
        for phase in ("new", "preflight", "confirmed", "submitting", "submitted"):
            self.assertEqual(self.today(phase), {"d": "2026-12-24", "phase": "wait", "pos": [], "hedge": None, "skip": []}, phase)
        self.assertEqual(self.today("skipped")["phase"], "skipped")
        self.assertIsNone(self.today("opened", stage="paper"))

    def test_open_positions(self):
        t = self.today("opened", [
            fill("AAA-B", "AAA", "BUY", 600, 20.0), fill("AAA-B", "AAA", "BUY", 400, 20.1), fill("IWM-H", "IWM", "SELL", 100, 260.0),
            fill("IWM-HT", "IWM", "BUY", 20, 259.0), fill("DDD-BI", "DDD", "BUY", 50, 40.0, t="2026-12-24T14:50:00Z")],
            intraday={"signals": [{"t": "DDD", "score": 4, "action": "wait"}, {"t": "DDD", "score": 4, "action": "enter"}]})
        a, d = t["pos"]
        self.assertEqual((a["t"], a["w"], a["in"], a["out"], a["sold"], a["b"], a["score"]), ("AAA", 0.2004, 20.04, None, 0.0, 0, 3))
        self.assertEqual((d["t"], d["b"], d["score"], d["at"]), ("DDD", 1, 4, "2026-12-24T14:50:00Z"))
        self.assertEqual((t["hedge"]["w"], t["hedge"]["in"], t["hedge"]["out"], t["hedge"]["sold"]), (0.26, 260.0, 259.0, 0.2))
        self.assertEqual(t["skip"], [{"t": "BBB", "why": "k"}])

    def test_unfilled_and_closed(self):
        self.assertIn({"t": "AAA", "why": "nofill"}, self.today("opened")["skip"])
        plan = {"variant": "c100", "lines": [{"t": "AAA", "score": 3, "order_ref": DAY + "AAA-B"}], "skipped": []}
        self.assertEqual(self.today("opened", plan=plan, orders={DAY + "AAA-B": {"status": "Inactive", "error": "201"}})["skip"], [{"t": "AAA", "why": "reject"}])
        p = self.today("closed", [fill("AAA-B", "AAA", "BUY", 1000, 20.0), fill("AAA-S", "AAA", "SELL", 1000, 21.0, t="2026-12-24T18:00:00Z")])["pos"][0]
        self.assertEqual((p["out"], p["sold"]), (21.0, 1.0))
        self.led["days"]["2026-12-24"] = {"stage": "live", "pnl_net": 10.0, "commission": 1.0, "trade_results": []}
        self.put("ledger.json", self.led)
        self.assertIsNone(self.build()["today"])                                              # день уже в книге

    def test_contour_mark_is_order_suffix(self):
        t = self.today("opened", [fill("BIIB-B", "BIIB", "BUY", 10, 150.0), fill("ZZZ-BI2", "ZZZ", "BUY", 10, 40.0)])
        self.assertEqual({p["t"]: p["b"] for p in t["pos"]}, {"BIIB": 0, "ZZZ": 1})

    def test_contour_hidden_while_buying(self):
        fills = [fill("AAA-B", "AAA", "BUY", 10, 20.0), fill("ZZZ-BI", "ZZZ", "BUY", 10, 40.0)]
        for status, want in (("entering", ["AAA"]), ("done", ["AAA", "ZZZ"])):
            t = self.today("opened", fills, intraday={"signals": [], "lines": {"ZZZ": {"status": status}}})
            self.assertEqual(sorted(p["t"] for p in t["pos"]), want, status)

    def test_stopped_is_kill_switch_file(self):
        self.assertFalse(self.build()["stopped"])
        (self.st / "STOP").write_text("просадка\n", encoding="utf-8")
        self.assertTrue(self.build()["stopped"])

    def test_left_after_close(self):
        self.assertEqual(self.build()["left"], [])
        self.put("days/2026-12-15.json", {"plan": {"variant": "c100"}, "result": {"open_left": {"CCC": 100, "IWM": -20}}})
        self.assertEqual(self.build()["left"], ["CCC", "IWM"])

    def test_no_book_no_file(self):
        for bad in ("", "{", '{"version": 2}'):
            (self.st / "ledger.json").write_text(bad, encoding="utf-8")
            with self.assertRaises(SystemExit):
                self.build()
        for key in ("stage", "trade_results"):
            led = json.loads(json.dumps(self.led))
            del led["days"]["2026-12-15"][key]
            self.put("ledger.json", led)
            with self.assertRaises(SystemExit):
                self.build()

    def test_refuses_to_guess(self):
        self.put("days/2026-12-15.json", {"plan": {"variant": "???"}})
        self.put("days/2026-12-10.json", {})
        with self.assertRaises(SystemExit):
            self.build()
        self.led["days"]["2026-12-15"]["pnl_net"] = None
        self.put("ledger.json", self.led)
        self.put("days/2026-12-15.json", {"plan": {"variant": "c100"}})
        with self.assertRaises(SystemExit):
            self.build()

    def test_write_only_on_change(self):
        out = self.st / "feed.json"
        self.assertTrue(bf.write(out, self.build()))
        self.assertEqual(out.stat().st_mode & 0o777, 0o644)
        self.assertFalse(bf.write(out, self.build(NOW + timedelta(minutes=5))))
        self.assertTrue(bf.write(out, self.build(NOW + timedelta(minutes=31))))
        self.led["days"]["2026-12-15"]["commission"] = 65.0
        self.put("ledger.json", self.led)
        self.assertTrue(bf.write(out, self.build(NOW + timedelta(minutes=32))))
        self.assertEqual(list(self.st.glob("feed.json.*")), [])

    def test_reader_never_writes_state(self):
        def snap():
            return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.st.rglob("*") if p.is_file()}
        before = snap()
        self.build()
        self.assertEqual(before, snap())

    def test_reasons(self):
        for text, code in (("за пределом K=3", "k"), ("скор 1 < 2", "score"), ("биржа листинга 'TXSE' не разрешена", "exch"),
                           ("для биржи листинга 'X' не задана доля участия в аукционе", "exch"), ("заявка $900 меньше минимума $1,000", "small"),
                           ("закрытие D0 5 против брокера 6 — расхождение > 5%", "px"), ("нет вчерашнего закрытия у брокера", "px"),
                           ("бумага с пометкой IBKR", "ibkr"), ("иное", "other")):
            self.assertEqual(bf.why_code(text), code, text)


if __name__ == "__main__":
    unittest.main(verbosity=0)
