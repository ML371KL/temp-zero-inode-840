#!/usr/bin/env python3
"""Результат бота ib840 для панели 840: книга и файл дня → один открытый файл feed.json.

ТОЛЬКО ЧТЕНИЕ. Скрипт не входит в пакет бота, ничего из него не импортирует, к шлюзу и в сеть не ходит, секретов не видит
(юнит panel840-botfeed.service: PrivateNetwork, каталог бота только на чтение). Бот пишет книгу и файл дня атомарной заменой
(os.replace), поэтому читатель не может ни задержать его, ни увидеть половину файла.

Зачем отдельно от `ib840 public-split`: та сводка пересчитывает каждую сделку на одинаковую сумму и выходит раз в сутки, поэтому
со счётом не сходится. Здесь — деньги счёта по дням, как в вечернем отчёте бота.

Единица — капитал нынешней ступени cap (c100 → 100 000 $): r = итог дня / cap, деньги — r × cap. Страница показывает их только по
паролю (воркер панели, /feed). Нет: номера счёта, стоимости счёта, чисел акций, заявок и плана до открытия (бумаги дня появляются
только после исполнения).
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))      # python3 -I не добавляет папку сценария, рядом лежит fpi.py

VERSION = 1
NY = ZoneInfo("America/New_York")
STATE = Path(os.environ.get("IB840_STATE", "/var/lib/ib840"))
OUT = Path(os.environ.get("PANEL840_OUT", "/var/lib/panel840/feed.json"))
HEARTBEAT_MIN = 30          # без изменений файл всё равно переписывается раз в полчаса: страница видит, что читатель жив
HEDGE = "IWM"
FILLED_PHASES = {"opened", "moc_placed", "closed", "reported"}
STAGES = {"live", "paper", "dry"}
CONTOUR_B = re.compile(r"-BI\d*$")      # покупка контура B: …-BI, -BI2, -BI3; у тикеров BIIB, BILL «-BI» стоит в середине


def rung_usd(variant) -> float | None:
    """Капитал ступени по её имени: small → 15 000, c100 → 100 000, c200 → 200 000."""
    if variant == "small":
        return 15000.0
    m = re.fullmatch(r"c(\d{2,4})", str(variant or ""))
    return float(m.group(1)) * 1000 if m else None


def read(p: Path) -> dict:
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def r7(v):
    return None if v is None else round(float(v), 7)


def why_code(text: str) -> str:
    """Причина, по которой бумага списка не вошла в план, — кодом: текст для показа живёт на странице."""
    t = str(text or "").lower()
    for code, words in (("k", ("за пределом k",)), ("score", ("скор",)), ("exch", ("биржа листинга", "биржи листинга")),
                        ("small", ("меньше минимума",)), ("px", ("закрыти",)), ("ibkr", ("ibkr", "client portal", "ptp", "помет"))):
        if any(w in t for w in words):
            return code
    return "other"


def legs(day_file: dict) -> dict:
    """Исполнения дня по бумагам: куплено, продано, комиссии, признак контура B (заявка …-BI)."""
    by: dict = {}
    for f in (day_file.get("fills") or {}).values():
        ref = str(f.get("order_ref") or "")
        d = by.setdefault(f["symbol"], {"bq": 0, "bv": 0.0, "sq": 0, "sv": 0.0, "com": 0.0, "b": False, "t": None, "hq": 0, "hv": 0.0, "cq": 0, "cv": 0.0})
        side = "b" if f.get("action") == "BUY" else "s"
        d[side + "q"] += f["qty"]
        d[side + "v"] += f["qty"] * f["price"]
        d["com"] += float(f.get("commission") or 0)
        d["b"] = d["b"] or bool(CONTOUR_B.search(ref))
        if ref.endswith("-H"):                       # шорт хеджа на открытии: его цена — открытие IWM
            d["hq"] += f["qty"]
            d["hv"] += f["qty"] * f["price"]
        if "-HC" in ref:                                 # выкуп на закрытии: доходность IWM дня считается по нему, как в книге
            d["cq"] += f["qty"]
            d["cv"] += f["qty"] * f["price"]
        if side == ("s" if f["symbol"] == HEDGE else "b"):
            d["t"] = min(filter(None, (d["t"], f.get("time"))), default=None)
    return by


def today_block(day: str, ds: dict, base: float) -> dict | None:
    """Текущий день, пока его нет в книге. До открытия — только этап: плана наружу нет."""
    phase = ds.get("phase")
    if not phase or ds.get("stage") != "live":
        return None
    out = {"d": day, "phase": phase if phase in FILLED_PHASES or phase == "skipped" else "wait", "pos": [], "hedge": None, "skip": []}
    if phase not in FILLED_PHASES:
        return out
    by, score = legs(ds), {}
    for ln in (ds.get("plan") or {}).get("lines") or []:
        score[ln["t"]] = ln.get("score")
    for s in (ds.get("intraday") or {}).get("signals") or []:
        if s.get("action") == "enter":
            score.setdefault(s["t"], s.get("score"))
    # бумага контура B, которую бот ещё докупает (до минуты), наружу не идёт
    buying = {t for t, ln in ((ds.get("intraday") or {}).get("lines") or {}).items() if ln.get("status") == "entering"}
    for sym, d in sorted(by.items(), key=lambda kv: -kv[1]["bv"]):
        if sym == HEDGE or not d["bq"] or sym in buying:
            continue
        px = d["bv"] / d["bq"]
        out["pos"].append({"t": sym, "w": r7(d["bv"] / base), "in": round(px, 4), "out": round(d["sv"] / d["sq"], 4) if d["sq"] else None,
                           "sold": r7(d["sq"] / d["bq"]), "com": r7(d["com"] / base), "b": int(d["b"]), "score": score.get(sym),
                           "at": d["t"] if d["b"] else None})
    h = by.get(HEDGE)
    if h and h["sq"]:
        # w — проданное на открытии; back — уже выкупленная доля (излишек после открытия, затем закрытие) и её средняя цена
        out["hedge"] = {"t": HEDGE, "w": r7(h["sv"] / base), "in": round(h["hv"] / h["hq"] if h["hq"] else h["sv"] / h["sq"], 4),
                        "out": round(h["bv"] / h["bq"], 4) if h["bq"] else None, "cl": round(h["cv"] / h["cq"], 4) if h["cq"] else None,
                        "sold": r7(h["bq"] / h["sq"]), "com": r7(h["com"] / base)}
    held = {p["t"] for p in out["pos"]}
    out["skip"] = [{"t": s["t"], "why": why_code(s.get("why"))} for s in (ds.get("plan") or {}).get("skipped") or [] if s.get("t") not in held]
    # бумага плана без покупки: заявку отклонили (биржа или брокер) либо она не исполнилась на открытии
    orders = ds.get("orders") or {}
    for ln in (ds.get("plan") or {}).get("lines") or []:
        if ln["t"] not in held:
            o = orders.get(ln.get("order_ref")) or {}
            out["skip"].append({"t": ln["t"], "why": "reject" if o.get("error") or o.get("status") in ("Rejected", "Inactive") else "nofill"})
    return out


def build(state: Path, now: datetime) -> dict:
    led = read(state / "ledger.json")
    if not isinstance(led.get("days"), dict):
        raise SystemExit("книга не читается или сменила формат — файл не пишется")
    for d, s in led["days"].items():
        if s.get("stage") not in STAGES or not isinstance(s.get("trade_results"), list):
            raise SystemExit(f"книга, день {d}: нет этапа или сделок — файл не пишется")
    days = sorted((d, s) for d, s in led["days"].items() if s["stage"] == "live")
    files = {d: read(state / "days" / f"{d}.json") for d, _ in days}
    ny_day = now.astimezone(NY).date().isoformat()
    cur = {} if any(d == ny_day for d, _ in days) else read(state / "days" / f"{ny_day}.json")
    variants = [(files[d].get("plan") or {}).get("variant") for d, _ in days] + [(cur.get("plan") or {}).get("variant")]
    rungs = [rung_usd(v) for v in variants]
    known = [r for r in rungs if r]
    if not known:
        raise SystemExit("ступень капитала не определена — файл не пишется")
    base = known[-1]
    hist = []
    for (d, s), rung in zip(days, rungs):
        if s.get("pnl_net") is None:
            raise SystemExit(f"книга, день {d}: нет итога — файл не пишется")
        plan = files[d].get("plan") or {}
        score = {ln["t"]: ln.get("score") for ln in plan.get("lines") or []}
        tr = [{"t": t["t"], "in": t["buy"], "out": t["sell"], "ret": t["ret"], "ex": t.get("ex"), "w": r7(t["notional"] / base),
               "net": r7(t["net_usd"] / base), "b": b, "score": t.get("score", score.get(t["t"]))}
              for rows, b in ((s.get("trade_results") or [], 0), (s.get("intraday_results") or [], 1)) for t in rows]
        res = files[d].get("result") or {}
        net = sum(float(t["net_usd"]) for t in (s.get("trade_results") or []) + (s.get("intraday_results") or []))
        held = {t["t"] for t in tr}
        hist.append({"d": d, "k": r7(rung / base) if rung else None, "r": r7(s["pnl_net"] / base), "com": r7((s.get("commission") or 0) / base),
                     # нога хеджа дня вместе с её комиссиями: итог счёта минус нетто всех сделок
                     "hedge": r7((float(s["pnl_net"]) - net) / base), "iwm": r7(res.get("iwm_ret")), "tr": tr,
                     "skip": [{"t": x["t"], "why": why_code(x.get("why"))} for x in plan.get("skipped") or [] if x.get("t") not in held]})
    # не продано на закрытии последнего дня книги: в его итог не входит, продаётся на следующем открытии
    left = sorted((files[days[-1][0]].get("result") or {}).get("open_left") or {}) if days else []
    return {"v": VERSION, "built": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "stage": "live", "cap": base,
            "stopped": (state / "STOP").exists(), "bstop": bool(led.get("intraday_stop")), "hold": bool(led.get("require_ok")),
            "left": left, "days": hist, "today": today_block(ny_day, cur, base) if cur else None}


def shadow_block(state: Path, book: dict) -> dict | None:
    """Теневые варианты бота (shadow.py) по живым дням книги. Беда с ними на деньги бота не влияет."""
    try:
        from shadow import block
        return block({d: read(state / "days" / f"{d}.json") for d in book})
    except Exception as e:  # noqa: BLE001
        print(f"тени: {type(e).__name__}: {e}", file=sys.stderr)
        return None


def fpi_block(path: Path) -> dict | None:
    """Свод «если бы бот брал иностранные» (fpi.py). Любая беда с ним — сводка бота уходит без него."""
    try:
        from fpi import block
        return block(read(path))
    except Exception as e:  # noqa: BLE001 — деньги бота важнее справочной строки
        print(f"fpi: {type(e).__name__}: {e}", file=sys.stderr)
        return None


def write(path: Path, data: dict) -> bool:
    """Атомарная запись. Без изменений (кроме built) файл не трогается, пока не прошёл HEARTBEAT_MIN."""
    old = read(path)
    if old and {k: v for k, v in old.items() if k != "built"} == {k: v for k, v in data.items() if k != "built"}:
        age = datetime.fromisoformat(data["built"].replace("Z", "+00:00")) - datetime.fromisoformat(old["built"].replace("Z", "+00:00"))
        if timedelta(0) <= age < timedelta(minutes=HEARTBEAT_MIN):
            return False
    write_json(path, data)
    return True


def write_json(path: Path, data: dict) -> None:
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def main() -> int:
    data = build(STATE, datetime.now(timezone.utc))
    fpi = fpi_block(OUT.parent / "fpi.json")
    if fpi:
        data["fpi"] = fpi
    sh = shadow_block(STATE, [d["d"] for d in data["days"]])
    if sh:
        data["shadow"] = sh
    if "--print" in sys.argv:
        print(json.dumps(data, ensure_ascii=False))
        return 0
    changed = write(OUT, data)
    n = sum(len(d["tr"]) for d in data["days"])
    print(f"feed: дней {len(data['days'])}, сделок {n}, сегодня {(data['today'] or {}).get('phase', '—')}, {'записан' if changed else 'без изменений'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
