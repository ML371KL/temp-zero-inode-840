// Всплеск покупок инсайдеров: состояние по полю breadth (scripts/lib/morning.mjs). Чистые функции.
//
// Месяц идёт — его число ещё растёт (новые эмитенты только добавляются), поэтому перешедший порог неполный месяц почти наверняка останется всплеском.
// Не перешедший — ничего не значит: в сумме трёх месяцев он пока почти пустой (в первые дни отклонение −2…−4), и как уровень не показывается.
export const HOLD = 12;             // месяцев после всплеска, за которые мерили рынок
export const GAP = 6;               // перерыв больше полугода — новый всплеск. В таблице ниже так и есть: 12.2014 и 08.2015 — два, 05–06 и 12.1994 — один
const num = v => typeof v === 'number' && Number.isFinite(v);
const diff = (a, b) => (Number(a.slice(0, 4)) - Number(b.slice(0, 4))) * 12 + Number(a.slice(5)) - Number(b.slice(5));

// Рынок США с дивидендами после начала всплеска: dd — от максимума на входе, m3 и m12 — через 3 и 12 месяцев, low — худшая точка за год. Счёт по сделкам
// SEC с 1978 года (audit-840-panel-2026-12-24/surge-check/C: 02.1982–08.1998 — архив, до 2003 года вход с пропуском месяца; 2007 — база короче обычной).
// 12.2014 — по определению панели (z 2,09), исходы — тем же счётом, что у остальных (весь рынок с дивидендами, вход на закрытии месяца). S&P 500 со входом
// днём позже — −0,1% (исследователь Б), поэтому такой год — «около нуля», а не плюс
export const EPISODES = [
  { at: 'февраль 1982', dd: -0.14, m3: -0.008, m12: 0.47, low: -0.07 }, { at: 'январь 1984', dd: -0.05, m3: -0.036, m12: 0.211, low: -0.05 },
  { at: 'октябрь 1987', dd: -0.25, m3: 0.179, m12: 0.239, low: -0.03 }, { at: 'октябрь 1990', dd: -0.19, m3: 0.167, m12: 0.249, low: -0.02 },
  { at: 'май 1994', dd: -0.05, m3: 0.056, m12: 0.252, low: 0 }, { at: 'август 1998', dd: -0.21, m3: 0.216, m12: 0.275, low: -0.08 },
  { at: 'август 2007', dd: -0.05, m3: 0.01, m12: -0.1, low: -0.15 }, { at: 'декабрь 2008', dd: -0.35, m3: -0.099, m12: 0.286, low: -0.24 },
  { at: 'декабрь 2014', dd: -0.014, m3: 0.017, m12: 0.002, low: -0.077 }, { at: 'август 2015', dd: -0.07, m3: 0.051, m12: 0.112, low: -0.09 },
  { at: 'декабрь 2018', dd: -0.15, m3: 0.139, m12: 0.306, low: -0.02 }, { at: 'март 2020', dd: -0.24, m3: 0.229, m12: 0.648, low: -0.05 },
];
export const USUAL = 0.147;         // обычный год рынка за тот же срок
export const DEEP = -0.1;
export const after = deep => { const e = EPISODES.filter(x => (x.dd <= DEEP) === deep); return { n: e.length, up: e.filter(x => x.m12 >= 0.005).length, mean: e.reduce((a, x) => a + x.m12, 0) / e.length }; };

// { kind, m, start, at, z, b3, need, left } : on — последний полный месяц всплеск; forming — порог прошёл неполный месяц; after — год от начала всплеска ещё идёт; none.
// start и m — первый и последний месяц всплеска, at — месяц, к которому относятся z, b3 и need (у after и none — последний полный)
export function surgeState(b) {
  const h = (b?.history ?? []).filter(x => num(x?.b3)), thr = b?.thr ?? 2;
  if (!h.length || !num(b.z)) return null;
  const full = h.findIndex(x => x.m === b.asOf), last = h.at(-1), cur = last.p && num(last.z) ? last : null;
  const need = i => { const p = h.slice(Math.max(0, i - 36), i).map(x => x.b3); if (p.length < 24) return null; const m = p.reduce((a, v) => a + v, 0) / p.length; return Math.ceil(m + thr * Math.sqrt(p.reduce((a, v) => a + (v - m) ** 2, 0) / (p.length - 1))); };
  // сила к пяти годам: трёхлетняя база после тихих лет низкая, и порог берётся легче (12.2026: 2,3 к трём годам и 0,8 к пяти; в 2008, 2015, 2018 и 2020 к пяти было больше 2, в 12.2014 — 1,2)
  const long = i => { const p = h.slice(Math.max(0, i - 60), i).map(x => x.b3); if (p.length < 48) return null; const m = p.reduce((a, v) => a + v, 0) / p.length; return (h[i].b3 - m) / Math.sqrt(p.reduce((a, v) => a + (v - m) ** 2, 0) / (p.length - 1)); };
  const hit = x => !x.p && num(x.z) && x.z >= thr;
  // всплеск начинается с первого месяца после перерыва: от него и мерили рынок. С перерывом в год обвал через 8 месяцев после слабого всплеска достался бы слабому
  const start = x => { let s = x; for (const y of h.slice(0, h.indexOf(x)).reverse()) if (hit(y) && diff(s.m, y.m) <= GAP) s = y; return s.m; };
  // слабый — если ни один его месяц не взял порог к пяти годам: 01.2019 (1,8) не делает слабым всплеск 12.2018 (2,3).
  // У месяца годичной давности пяти лет истории уже нет — он не в счёт, иначе слабый всплеск сам становился бы сильным
  const weak = (x, from) => long(h.indexOf(x)) !== null && h.filter(y => y === x || (hit(y) && y.m >= from && y.m < x.m)).every(y => { const v = long(h.indexOf(y)); return v === null || v < thr; });
  const pack = (kind, x, s = x) => { const i = h.indexOf(x), from = start(s); return { kind, m: s.m, start: from, at: x.m, z: x.z, b3: x.b3, need: need(i), z5: long(i), weak: x === s && weak(x, from), thr, cur: cur && x !== cur ? cur : null }; };
  if (b.surge && full >= 0) return pack('on', h[full]);
  if (cur && cur.z >= thr && cur.b3 >= (need(h.length - 1) ?? 0)) return pack('forming', cur);
  const was = h.filter(hit).at(-1), top = h[full] ?? last, left = was ? HOLD - diff(b.asOf, start(was)) : 0;
  return left > 0 ? { ...pack('after', top, was), left } : pack('none', top);
}
