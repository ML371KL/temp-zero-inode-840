#!/usr/bin/env python3
"""«Если бы бот брал иностранные»: разница двух планов каждого дня — с бумагами `fpi: true` в общей очереди и без них.

ТОЛЬКО ЧТЕНИЕ, заявок и сети нет. Очередь и размеры считает код самого бота (ib840.morning, ib840.plan), поэтому правила — те, что стоят на
сервере. Главная защита: план без иностранных обязан совпасть с настоящим планом дня до акции. Не совпал (сменились правила, другой состав
списка) — день «не посчитан», а не посчитан как-нибудь. Посчитанный день больше не меняется (fpi.json), цены и правила задним числом его не трогают.

Итог бумаги — как у бота: покупка на открытии, если оно не выше лимита, продажа на закрытии, шорт IWM на ту же сумму, минус комиссии IBKR.
Начало — вход 19.11.2026: раньше бот брал эти бумаги сам. Дни малой ступени (до 11.12.2026) считаются на $100 тыс. Допуск IBKR к иностранной бумаге
неизвестен (бот её не пробует) — считается «есть». Два независимых пересчёта — audit-840-panel-2026-12-24/fpi-check, 25.12.2026.
"""
from __future__ import annotations

import json
import os
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))      # python -I не добавляет папку сценария
from botfeed import read, rung_usd, write_json

STATE = Path(os.environ.get("IB840_STATE", "/var/lib/ib840"))
OUT = Path(os.environ.get("PANEL840_FPI", "/var/lib/panel840/fpi.json"))
LIST = Path(os.environ.get("PANEL840_LIST", "/run/panel840/morning.json"))
TICKERS = Path(os.environ.get("PANEL840_TICKERS", "/run/panel840/tickers.json"))
CONFIG = Path(os.environ.get("IB840_CONFIG", "/etc/ib840/ib840.toml"))
VERSION = 1
FROM = "2026-11-19"
FULL = 100000.0
FIRST_YEAR = "2027-03-18"      # закон действует с 18.03.2026: до этого дня «покупок за год не было» у иностранной бумаги ничего не значит
SEC_FEE, TAF = 20.6e-6, 0.000195
EXCH = {"Nasdaq": "NASDAQ", "CBOE": "BATS"}


class Skip(Exception):
    """День посчитать нельзя: код причины."""


def order_fee(q: float, px: float, sell: bool) -> float:
    fee = min(max(1.0, 0.005 * q), 0.01 * q * px) if q > 0 else 0.0
    return fee + (SEC_FEE * q * px + min(TAF * q, 9.79) if sell else 0.0)


def exchanges(tickers: dict) -> dict:
    out = {}
    for v in tickers.values():
        for t, ex in v.get("all") or [[v.get("ticker"), v.get("exchange")]]:
            out[str(t).upper()] = EXCH.get(ex, ex)
    return out


def day_plans(day: str, ds: dict, rows: list, filing: str, rule: dict, part: dict, exch: dict):
    """(план без иностранных, план с ними, капитал расчёта, строки списка по тикерам, иностранные события)."""
    from ib840 import morning as mo, plan as pl

    real, lst = ds.get("plan") or {}, ds.get("list")
    if ds.get("stage") != "live" or not real or not lst:
        raise Skip("noplan")
    if real.get("lines") and not ds.get("fills"):
        raise Skip("notrade")                                  # план был, покупок не было: стоп, нет подтверждения, сбой
    o = real.get("order") or {}
    q = o.get("quality") or {}
    known, prev = q.get("cands") or {}, (ds.get("shadow") or {}).get("prev") or {}
    by_t = {r["t"]: r for r in rows}
    lines = {x["t"]: x for x in real["lines"]}
    # кандидаты бота того утра: план, отсев по пределу мест и по минимуму заявки. Отсев по другим причинам в очередь не вставал
    wait = [s["t"] for s in real.get("skipped") or [] if any(w in str(s.get("why")) for w in ("за пределом K", "меньше минимума"))]
    cands = []
    for t in [*lines, *wait]:
        r = {**by_t.get(t, {}), **{k: lines[t][k] for k in ("score", "mx", "dv", "px") if t in lines}}
        if "px" not in r:
            if any(s["t"] == t and "минимума" in s["why"] for s in real["skipped"]):
                raise Skip("list")
            continue                                           # дальше предела мест и в списке уже под другим классом: на план не влияет
        cands.append(mo.Candidate(t=t, score=int(r["score"]), mx=float(r.get("mx") or r.get("val") or 0), dv=float(r["dv"]), px=float(r["px"]), filing_day=filing,
                                  prev=prev.get(t, r.get("prev")), lag=(known.get(t) or {}).get("lag", r.get("lag")), prev_known=True))
    events = []
    for r in rows:
        if mo.is_fpi(r.get("fpi")) and r.get("score", 0) >= rule["score_min"] and r["px"] >= rule["min_price"] and r["dv"] >= rule["min_dv"]:
            if r["t"] not in exch or (q.get("on") and r.get("lag") is None):
                raise Skip("fields")
            p = r.get("prev")
            events.append(mo.Candidate(t=r["t"], score=int(r["score"]), mx=float(r.get("mx") or r.get("val") or 0), dv=float(r["dv"]), px=float(r["px"]), filing_day=filing,
                                       prev=999 if p is None and day < FIRST_YEAR else p, lag=r.get("lag"), prev_known=True))
    q_on = bool(q.get("on"))
    st, extra = o.get("strong") or {}, {}
    if st.get("on"):                                           # места и потолок для сильных: без них иностранная сильная бумага встала бы не на своё место
        from ib840.config import Strong
        extra["strong"] = Strong(on=True, slots=st["slots"], from_q=st["from"], cap=st["cap"])

    def build(cs, capital, K, f):
        cs = mo.ordered(cs, o.get("order") or "main", o.get("repeat_days", 14), o.get("repeat_from", 1), q_on)
        return pl.build(day, cs, variant="", capital=capital, K=K, f=f, exchange_of=lambda t: (lines.get(t) or {}).get("exchange") or exch.get(t),
                        expected_of=lambda t, dv: ((lines[t]["expected_open_usd"], "") if t in lines else (part["auction_share_default"] * dv, "")),
                        nyse_family=part["nyse_family"], nasdaq=part["nasdaq"], max_order_usd=rule["max_order_usd"], min_order_usd=rule["min_order_usd"],
                        loo_limit_pct=rule["loo_limit_pct"], allowed_exchanges=set(rule["allowed_exchanges"]), score_min=int(rule["score_min"]),
                        mult_of=(lambda c: mo.quality_mult(c, q["mult"])) if q_on else None, **extra)

    same = build(cands, real["capital"], real["K"], real["f"])
    if [(x.t, x.shares) for x in same.lines] != [(x["t"], x["shares"]) for x in real["lines"]]:
        raise Skip("rules")
    rung = rung_usd(real.get("variant"))
    if not rung:
        raise Skip("rules")
    cap = max(rung, FULL)
    K, f = (3, 1 / 3) if rung < FULL else (real["K"], real["f"])
    return build(cands, cap, K, f), build(cands + events, cap, K, f), cap, by_t, events


def day_result(day: str, ds: dict, rows: list, filing: str, rule: dict, part: dict, exch: dict) -> dict:
    base, both, cap, by_t, events = day_plans(day, ds, rows, filing, rule, part, exch)
    out = {"d": day, "ok": 1, "ev": len(events)}
    if not events:
        return out
    pr = (ds.get("result") or {}).get("by_prints") or {}
    prints = {x["t"]: x for x in pr.get("lines") or []}
    h = pr.get("hedge") or {}
    iwm = h["close"] / h["open"] - 1 if h.get("open") and h.get("close") else next((by_t[e.t]["b"] for e in events if by_t[e.t].get("b") is not None), None)

    def net(x) -> float:
        p, r = prints.get(x.t) or {}, by_t.get(x.t) or {}
        op, cl = p.get("open") or r.get("o"), p.get("close") or r.get("c")
        if not op or not cl or iwm is None:
            raise Skip("price")
        if op > x.limit + 1e-9:
            return 0.0                                         # открылась выше лимита: не куплена, место занято
        usd = x.shares * op
        ipx = h.get("open") or 267.0                           # цена IWM нужна только для числа акций хеджа в комиссии
        fee = order_fee(x.shares, op, False) + order_fee(x.shares, cl, True) + 0.01 * usd / ipx + SEC_FEE * usd
        return x.shares * (cl - op) - usd * iwm - fee

    a, b = {x.t: net(x) for x in base.lines}, {x.t: net(x) for x in both.lines}
    ours = {e.t for e in events}
    out["in"] = [[t, round(v, 2)] for t, v in b.items() if t in ours]
    out["out"] = [[t, round(v, 2)] for t, v in a.items() if t not in b]
    out["usd"] = round(sum(b.values()) - sum(a.values()), 2)
    out["cap"] = cap
    return out


def update(state: dict, doc: dict, days_dir: Path, rule: dict, part: dict, exch: dict, last: str) -> dict:
    """Досчитывает дни списка, которых ещё нет среди посчитанных. last — последний закрытый торговый день книги."""
    days = dict(state.get("days") or {})
    for x in doc.get("days") or []:
        day = x.get("entry")
        if not day or not FROM <= day <= last or (days.get(day) or {}).get("ok"):
            continue
        try:
            if (doc.get("fpi") or {}).get("warn"):
                raise Skip("flag")
            days[day] = day_result(day, read(days_dir / f"{day}.json"), x["rows"], x["date"], rule, part, exch)
        except Skip as e:
            days[day] = {"d": day, "why": str(e)}
        except (KeyError, TypeError, ValueError, AttributeError, ImportError) as e:    # другой выпуск бота или другой вид файла
            days[day] = {"d": day, "why": "rules", "err": f"{type(e).__name__}: {e}"[:160]}
    return {"v": VERSION, "days": dict(sorted(days.items()))}


def block(state: dict) -> dict | None:
    """Свод для страницы: числа строки, интервал 95% (перевыборка дней, зерно постоянное) и дни, где план изменился бы."""
    days = list((state.get("days") or {}).values())
    ok = [d for d in days if d.get("ok")]
    if not ok:
        return None
    usd = [d.get("usd", 0.0) for d in ok]
    rnd = random.Random(840)
    boot = sorted(sum(rnd.choices(usd, k=len(usd))) for _ in range(4000))
    rows = [{"d": d["d"], "in": d["in"], "out": d["out"], "usd": d["usd"]} for d in ok if d.get("in")]
    tot = lambda k: round(sum(v for r in rows for _, v in r[k]), 2)   # noqa: E731
    return {"from": FROM, "upTo": ok[-1]["d"], "n": len(ok), "ev": sum(d["ev"] for d in ok), "in": sum(len(r["in"]) for r in rows), "out": sum(len(r["out"]) for r in rows),
            "inUsd": tot("in"), "outUsd": tot("out"), "usd": round(sum(usd), 2), "lo": round(boot[100]), "hi": round(boot[3899]),
            "miss": [d["d"] for d in days if not d.get("ok")], "rows": rows}


def main() -> int:
    import tomllib                       # только здесь: читателю книги нужен один block()

    cfg = tomllib.loads(CONFIG.read_text(encoding="utf-8"))
    rule = {**cfg["rule"], "max_order_usd": float(cfg["guards"]["max_order_usd"])}
    led = read(STATE / "ledger.json").get("days") or {}
    last = max((d for d, s in led.items() if s.get("stage") == "live"), default="")
    doc = read(LIST)
    if not doc.get("days") or not last:
        raise SystemExit("нет списка или книги — ничего не меняю")
    old = read(OUT)
    if OUT.exists() and old.get("v") != VERSION:
        raise SystemExit("fpi.json не читается или другой версии — не затираю посчитанное")
    new = update(old, doc, STATE / "days", rule, cfg["participation"], exchanges(read(TICKERS)), last)
    if "--print" in sys.argv:
        print(json.dumps({"state": new, "block": block(new)}, ensure_ascii=False))
        return 0
    if new != old:
        write_json(OUT, new)
    b = block(new) or {}
    print(f"fpi: дней {b.get('n', 0)}, не посчитано {b.get('miss')}, попало {b.get('in')}, вытеснено {b.get('out')}, разница {b.get('usd')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
