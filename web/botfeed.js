// Результат бота: деньги счёта по дням (ops/panel840-botfeed/botfeed.py → воркер панели /feed). Чистые функции без DOM и сети.
//
// Все величины — доли капитала нынешней ступени cap; в долларах — доля × cap. Складываются: сумма дней и сумма строк дня равны
// итогу счёта, как в вечернем отчёте бота.
export const FEED_VERSION = 1;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const num = v => typeof v === 'number' && Number.isFinite(v);
const EPS = 1e-5;

// Сводка годится целиком или не годится вовсе: по каждому дню акции + хедж + контур B обязаны давать итог дня
export function cleanFeed(raw) {
  if (!raw || raw.v !== FEED_VERSION || raw.stage !== 'live' || !(num(raw.cap) && raw.cap > 0) || !Array.isArray(raw.days) || Number.isNaN(Date.parse(raw.built))) return null;
  let prev = '';
  for (const d of raw.days) {
    if (!d || !DAY.test(d.d ?? '') || d.d <= prev || !num(d.r) || !num(d.com) || !num(d.hedge) || !Array.isArray(d.tr)) return null;
    for (const t of d.tr) if (typeof t.t !== 'string' || !num(t.in) || !num(t.out) || !num(t.ret) || !num(t.w) || !num(t.net)) return null;
    if (Math.abs(d.tr.reduce((a, t) => a + t.net, 0) + d.hedge - d.r) > EPS) return null;
    prev = d.d;
  }
  const t = raw.today;
  if (t && (!DAY.test(t.d ?? '') || !Array.isArray(t.pos) || t.pos.some(p => typeof p.t !== 'string' || !num(p.w) || !num(p.in)))) return null;
  return raw;
}

// «Если бы бот брал иностранные» (ops/panel840-botfeed/fpi.py). Числа — в долларах; негодный свод не показывается, на деньги бота он не влияет
export function cleanFpi(raw) {
  if (!raw || !DAY.test(raw.from ?? '') || !DAY.test(raw.upTo ?? '') || !['n', 'ev', 'in', 'out', 'inUsd', 'outUsd', 'usd', 'lo', 'hi'].every(k => num(raw[k])) || !Array.isArray(raw.rows) || !Array.isArray(raw.miss)) return null;
  const legs = a => Array.isArray(a) && a.every(x => typeof x?.[0] === 'string' && num(x[1]));
  if (!raw.rows.every(r => DAY.test(r?.d ?? '') && legs(r.in) && legs(r.out) && num(r.usd)) || Math.abs(raw.rows.reduce((a, r) => a + r.usd, 0) - raw.usd) > 0.5) return null;
  return raw;
}

// Теневые варианты бота (ops/panel840-botfeed/shadow.py): доллары, у каждого варианта — план бота за те же дни
export function cleanShadow(raw) {
  const ok = Array.isArray(raw?.rows) && raw.rows.length && raw.rows.every(r => typeof r?.k === 'string' && DAY.test(r.from ?? '') && DAY.test(r.upTo ?? '') && ['K', 'f', 'n', 'tr', 'usd', 'base', 'lo', 'hi'].every(k => num(r[k])));
  return ok ? raw.rows : null;
}

const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Итог за всё время по слагаемым и числа сделок. main — сделки утреннего списка, b — контур B
export function totals(feed) {
  const days = feed.days, tr = days.flatMap(d => d.tr), main = tr.filter(t => !t.b), b = tr.filter(t => t.b);
  const sum = (a, k) => a.reduce((x, y) => x + y[k], 0);
  let cum = 0, peak = 0, dd = 0, ddAt = null;
  const curve = days.map(d => {
    cum += d.r;
    if (cum > peak) peak = cum;
    if (cum - peak < dd) { dd = cum - peak; ddAt = d.d; }
    return { d: d.d, r: d.r, cum, k: d.k };
  });
  // перевес сделки к IWM — только сделки утреннего списка: у контура B вход внутри дня, доходности IWM за те же часы в книге нет
  const ex = main.filter(t => num(t.ex));
  const net = ex.map(t => t.ex - (t.ret - t.net / t.w));
  return {
    since: days[0]?.d ?? null, upTo: days.at(-1)?.d ?? null, days: days.length, upDays: days.filter(d => d.r > 0).length,
    r: sum(days, 'r'), com: sum(days, 'com'), stocks: sum(main, 'net'), hedge: sum(days, 'hedge'), b: sum(b, 'net'),
    n: tr.length, nMain: main.length, nB: b.length, curve, dd, ddAt,
    edge: { n: ex.length, mean: mean(ex.map(t => t.ex)), median: median(ex.map(t => t.ex)), win: ex.length ? ex.filter(t => t.ex > 0).length / ex.length : null, net: mean(net) },
    // с какого дня работает полный капитал: дни до него — ступень поменьше
    fullFrom: days.find((d, i) => d.k === 1 && i > 0 && days[i - 1].k !== 1)?.d ?? null, smallK: days[0]?.k ?? null,
  };
}

// Перенос дня на показ: строки бота за день из книги либо из текущего файла дня. px(t) → цена «сейчас» или null.
// Возвращает { d, live, rows, hedge, com, r, partial } — r: итог дня; partial — у части строк нет цены, итог неполный.
export function botDay(feed, day, px = () => null, iwmChg = null) {
  const h = feed?.days.find(x => x.d === day);
  if (h) {
    return { d: day, live: false, phase: 'reported', partial: false, r: h.r, com: h.com, iwm: h.iwm, skip: h.skip ?? [],
      rows: h.tr.map(t => ({ t: t.t, in: t.in, now: t.out, sold: true, chg: t.ret, ex: num(t.ex) ? t.ex : null, w: t.w, val: t.net, b: !!t.b, score: t.score, at: null, why: null })),
      hedge: h.hedge, hedged: Math.abs(h.hedge) > 1e-9 };
  }
  const c = feed?.today;
  if (!c || c.d !== day) return null;
  const mark = (p, short) => {
    // проданная часть — по цене исполнения, остаток — по живой цене
    const sold = Math.min(1, Math.max(0, p.sold ?? 0)), now = sold > 0.9999 ? p.out : px(p.t);
    if (sold < 0.9999 && !num(now)) return { now: null, chg: null, val: null, sold: false };
    const chg = (sold ? sold * (p.out / p.in - 1) : 0) + (1 - sold) * (now / p.in - 1);
    return { now, chg, val: (short ? -1 : 1) * p.w * chg - (p.com ?? 0), sold: sold > 0.9999 };
  };
  const hedge = c.hedge ? mark(c.hedge, true) : null;
  // доходность IWM дня: от нашей цены продажи на открытии до «сейчас» (или до цены выкупа)
  // cl — цена выкупа на закрытии без внутридневного выкупа излишка (-HT): так доходность IWM дня считает и книга бота. Хеджа нет — по рынку (iwmChg)
  const ipx = c.hedge ? (hedge.sold ? c.hedge.cl ?? c.hedge.out : px(c.hedge.t)) : null;
  const iwm = c.hedge ? (num(ipx) ? ipx / c.hedge.in - 1 : null) : num(iwmChg) ? iwmChg : null;
  const rows = c.pos.map(p => { const m = mark(p, false); return { t: p.t, in: p.in, now: m.now, sold: m.sold, chg: m.chg, ex: !p.b && m.chg !== null && iwm !== null ? m.chg - iwm : null, w: p.w, val: m.val, b: !!p.b, score: p.score, at: p.at,
    why: m.chg === null ? 'нет свежей цены этой бумаги' : iwm === null ? 'нет свежей цены IWM' : null }; });
  const all = [...rows.map(r => r.val), ...(hedge ? [hedge.val] : [])], partial = all.some(v => v === null);
  return { d: day, live: true, phase: c.phase, partial, r: all.length && !partial ? all.reduce((a, v) => a + v, 0) : null, com: null, iwm, skip: c.skip ?? [], rows, hedge: hedge?.val ?? null, hedged: !!c.hedge };
}
