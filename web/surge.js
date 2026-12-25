// Всплеск покупок инсайдеров: состояние по полю breadth (scripts/lib/morning.mjs). Чистые функции.
//
// Месяц идёт — его число ещё растёт (новые эмитенты только добавляются), поэтому перешедший порог неполный месяц почти наверняка останется всплеском.
export const HOLD = 12;             // месяцев после всплеска, за которые мерили рынок
const num = v => typeof v === 'number' && Number.isFinite(v);
const diff = (a, b) => (Number(a.slice(0, 4)) - Number(b.slice(0, 4))) * 12 + Number(a.slice(5)) - Number(b.slice(5));

// S&P 500 с дивидендами от конца первого месяца всплеска (пересчёт 25.12.2026, Yahoo ^SP500TR; покупки — audit-840-2026-11-04). dd — от максимума
// на конец того месяца, m3 и m12 — через 3 и 12 месяцев, low — худшая точка за эти 12 месяцев. Других всплесков с 2006 года не было
export const EPISODES = [
  { at: 'декабрь 2008', dd: -0.42, m3: -0.11, m12: 0.265, low: -0.25 },
  { at: 'август–октябрь 2015', dd: -0.07, m3: 0.061, m12: 0.126, low: -0.06 },
  { at: 'декабрь 2018 – январь 2019', dd: -0.14, m3: 0.136, m12: 0.315, low: -0.02 },
  { at: 'март–май 2020', dd: -0.24, m3: 0.205, m12: 0.564, low: -0.04 },
];
export const AFTER = { surge: 0.283, usual: 0.137 };   // среднее за 12 месяцев: по 9 месяцам всплеска и по 204 обычным

// { kind, m, z, b3, need, left } : on — последний полный месяц всплеск; forming — порог прошёл неполный месяц; after — всплеск был не больше года назад; none
export function surgeState(b) {
  const h = (b?.history ?? []).filter(x => num(x?.b3)), thr = b?.thr ?? 2;
  if (!h.length || !num(b.z)) return null;
  const full = h.findIndex(x => x.m === b.asOf), last = h.at(-1), cur = last.p && num(last.z) ? last : null;
  const need = i => { const p = h.slice(Math.max(0, i - 36), i).map(x => x.b3); if (p.length < 24) return null; const m = p.reduce((a, v) => a + v, 0) / p.length; return Math.ceil(m + thr * Math.sqrt(p.reduce((a, v) => a + (v - m) ** 2, 0) / (p.length - 1))); };
  const pack = (kind, x) => ({ kind, m: x.m, z: x.z, b3: x.b3, need: need(h.indexOf(x)), thr, cur: cur && x !== cur ? cur : null });
  if (b.surge && full >= 0) return pack('on', h[full]);
  if (cur && cur.z >= thr) return pack('forming', cur);
  const was = h.filter(x => !x.p && num(x.z) && x.z >= thr).at(-1), top = cur ?? h[full] ?? last;
  if (was && diff(b.asOf, was.m) <= HOLD) return { ...pack('after', was), left: HOLD - diff(b.asOf, was.m) };
  return pack('none', top);
}
