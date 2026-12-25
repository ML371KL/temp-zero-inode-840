"""Теневые варианты бота для страницы: что принёс бы каждый и что принёс план бота за те же дни.

Бот сам строит тени каждое утро и считает их вечером по аукционам, с хеджем и до комиссий (файл дня: shadow.plans, result.shadow). Здесь — только
сумма. План бота считается по тем же правилам (план по принтам), а не по счёту: отказ IBKR в заявке теням неизвестен и иначе стал бы их «заслугой».
Показываются варианты, которые бот считает сейчас (есть в последнем дне); у каждого свой срок. nz — дни, в которые вариант разошёлся с планом:
страница делает вывод и показывает разброс от 20 дней и 10 расхождений (в первый день разброс — одна точка, и любой вариант «лучше» или «хуже»).

Сменилось то, чем вариант отличается от плана (ступень, «качество», места для сильных), — счёт варианта начинается заново: прежние дни сравнивали его с
другим планом. st = 1 — у плана бота действует правило «места для сильных», а у теней его нет (day.build_plan): часть разницы — от него, а не от варианта.
"""
from __future__ import annotations

import random


def _px(ds: dict, t: str, kind: str):
    v = ((ds.get("prints") or {}).get(t) or {}).get(kind)
    if v and v[0]:
        return float(v[0])
    o = ((ds.get("official") or {}).get(t) or {}).get(kind)
    return float(o) if o else None


def plan_usd(ds: dict, lines: list) -> float | None:
    """Итог строк плана как у теней бота (day.shadow_results): открытие не выше лимита, продажа на закрытии, шорт IWM на сумму покупок."""
    longs = notional = 0.0
    for x in lines:
        o, c = _px(ds, x["t"], "open"), _px(ds, x["t"], "close")
        if not o or not c:
            return None
        if x.get("limit") and o > x["limit"] + 1e-9:
            continue
        longs += x["shares"] * (c - o)
        notional += x["shares"] * o
    if not notional:
        return 0.0
    ho, hc = _px(ds, "IWM", "open"), _px(ds, "IWM", "close")
    return round(longs - int(round(notional / ho)) * (hc - ho), 2) if ho and hc else None


def differs(plan: dict, p: dict) -> tuple:
    """Чем правила варианта отличаются от правил плана. Ключи quality и strong стоят в плане, когда правило включено в конфиге, — и в день, когда оно не сработало."""
    o = plan.get("order") or {}
    return (plan.get("K"), round(plan.get("f") or 0, 4), p["K"], round(p["f"], 4), (p.get("order") or "main") == (o.get("order") or "main"),
            ("quality" in p) == ("quality" in o), "strong" in o)


def spread(v: list) -> tuple:
    """99%: перевыборка дней, зерно постоянное — одни и те же дни дают одни и те же числа. Не 95%: вариантов несколько, а смотрят на них каждый вечер."""
    rnd = random.Random(840)
    s = sorted(sum(rnd.choices(v, k=len(v))) for _ in range(4000))
    return round(s[20]), round(s[3979])


def block(files: dict) -> dict | None:
    """files — {день: файл дня} живых дней по порядку."""
    seen: dict = {}
    rule: dict = {}
    last, strong = [], False
    for day, ds in files.items():
        plans = (ds.get("shadow") or {}).get("plans")
        if not isinstance(plans, list):
            continue
        res = {r["variant"]: r for r in (ds.get("result") or {}).get("shadow") or []}
        plan = ds.get("plan") or {}
        if not plan:                                           # тени записаны, а план нет (сбой посреди расчёта): сравнивать не с чем, и счёт это не рвёт
            continue
        base = plan_usd(ds, plan.get("lines") or [])
        last, strong = plans, "strong" in (plan.get("order") or {})
        cap = plan.get("capital")
        # план снят предохранителями целиком, а тени остались: ноль плана — не его правило
        cut = any("план нарушает предохранители" in str(x) for x in ds.get("critical") or [])
        for p in plans:
            if rule.get(p["variant"]) != (now := differs(plan, p)):
                rule[p["variant"]] = now
                seen.pop(p["variant"], None)
            if cut:
                continue
            # план урезан (позиция, застрявшая с прошлых дней, или мал счёт), а тени бот строит на полный капитал: разница была бы не от правила
            if cap is not None and p.get("capital") and cap < 0.95 * p["capital"]:
                continue
            # капитал меньше на доли процента (счёт у самой ступени): план приводится к капиталу теней, иначе разницу давал бы один размер
            same = base * p["capital"] / cap if base is not None and cap and p.get("capital") else base
            r = res.get(p["variant"])
            if base is None or not r or r.get("missing"):
                # в пустой день бот итога теней не пишет: у варианта без строк это честный ноль, со строками — день не посчитан
                if p.get("lines") or base is None:
                    continue
                r = {"trades": 0, "pnl": 0.0}
            seen.setdefault(p["variant"], []).append((day, float(r["pnl"]), same, int(r["trades"])))
    rows = []
    for p in last:
        v = seen.get(p["variant"])
        if v:
            d = [a - b for _, a, b, _ in v]
            lo, hi = spread(d)
            rows.append({"k": p["variant"], "K": p["K"], "f": round(p["f"], 4), "from": v[0][0], "upTo": v[-1][0], "n": len(v), "nz": sum(abs(x) >= 0.5 for x in d), "tr": sum(x[3] for x in v),
                         "usd": round(sum(x[1] for x in v), 2), "base": round(sum(x[2] for x in v), 2), "lo": lo, "hi": hi, "st": int(strong)})
    return {"rows": rows} if rows else None
