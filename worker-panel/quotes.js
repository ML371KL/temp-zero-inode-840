// Разбор ответов Yahoo для живых цен панели. Чистые функции без сети: их проверяет scripts/selftest.mjs.
//
// Откуда берётся что:
//  · цена «сейчас» — v7/quote, одним запросом на все бумаги; если он отказал — график (v8/chart);
//  · открытие дня — ТОЛЬКО внутридневной график. v7 и дневной бар в первые минуты торгов отдают вчерашнее открытие при сегодняшнем
//    времени котировки (11.12.2026: SKYD «+10% к IWM» при настоящих +2,5%; 24.12.2026 — и v7, и дневной бар).
const NY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
// Дата и минута дня по Нью-Йорку
export function nyParts(sec) {
  const p = Object.fromEntries(NY.formatToParts(new Date(sec * 1000)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
export const OPEN_MIN = 9 * 60 + 30;
const BAR_SEC = 300;                       // пятиминутный бар внутридневного графика
const pos = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
// Одна и та же цена: Yahoo местами отдаёт её числом float32 (11.489999771118164)
const one = (a, b) => pos(a) !== null && Math.abs(a / b - 1) < 1e-6;
export const yahooSymbol = t => String(t).toUpperCase().replace(/[./]/g, '-');

// Список тикеров запроса: вид Yahoo, без повторов, по алфавиту, не больше max
export function parseSymbols(raw, max) {
  return [...new Set(String(raw ?? '').split(',').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z0-9./-]{1,12}$/.test(s)).map(yahooSymbol))].sort().slice(0, max);
}

// Ответ v7 → { тикер: { p, t } } только по запрошенным. Состояние торгов (marketState) не отдаётся вовсе: сессию страница определяет по времени цены
export function fromQuote(result, symbols) {
  const out = {};
  for (const q of result ?? []) {
    const p = pos(q?.regularMarketPrice), t = pos(q?.regularMarketTime);
    if (symbols.includes(q?.symbol) && p !== null && t !== null) out[q.symbol] = { p, t };
  }
  return out;
}

// Ответ внутридневного графика (range=1d, interval=5m) → { p, t, day, o }. o — открытие первого пятиминутного бара той сессии, к которой
// относится цена, либо null. Дневной бар открытием не считается вовсе: 24.12.2026 в сегодняшнем баре у IWM, TSM, CRH и SPY стояло вчерашнее
// открытие (TSM 339,53 при настоящих 349,91), так же его отдаёт и v7.
// Последний бар ответа бывает «живым»: время — последней сделки, а не кратное пяти минутам, open — её же цена. Это не открытие: BPRE 24.12
// — восемь минут единственный бар 09:30:07 с 11,49, потом появился настоящий, 09:30:00 с 11,44 (аукцион — 11,45). Годится он в одном случае: все
// сделки дня шли по одной цене.
export function fromChart(body) {
  const r = body?.chart?.result?.[0], m = r?.meta;
  const p = pos(m?.regularMarketPrice), t = pos(m?.regularMarketTime);
  if (p === null || t === null) return null;
  const at = nyParts(t), ts = r.timestamp ?? [], opens = r.indicators?.quote?.[0]?.open ?? [];
  const today = x => { const bar = nyParts(x); return bar.day === at.day && bar.min >= OPEN_MIN; };
  let o = null;
  for (let i = 0; i < ts.length && o === null; i++) if (pos(ts[i]) !== null && ts[i] % BAR_SEC === 0 && pos(opens[i]) !== null && today(ts[i])) o = opens[i];
  if (o === null && ts.length === 1 && pos(ts[0]) !== null && today(ts[0]) && one(m.regularMarketDayHigh, p) && one(m.regularMarketDayLow, p)) o = p;
  return { p, t, day: at.day, o };
}

// Цена аукциона приходит в Yahoo с задержкой 15 минут: до неё первый бар несёт первую сделку (24.12.2026: CRH 88,045 → 87,96 в 09:47, BPRE
// 11,44 → 11,45 в 09:49). Поэтому открытия перечитываются после 10:00 и ещё раз после 11:00: у бумаги с поздним аукционом поправка приходит
// позже. Каждая память — под своим ключом, список — от нынешней к прежним: пока новое открытие не получено, годится известное
export const OPENS_RECHECK = [OPEN_MIN + 30, OPEN_MIN + 90];
export function opensKeys(day, sec) {
  const n = nyParts(sec), k = n.day === day ? OPENS_RECHECK.filter(x => n.min >= x).length : OPENS_RECHECK.length;
  return Array.from({ length: k + 1 }, (_, i) => `opens-${k - i}/${day}`);
}

// Какие открытия ещё спрашивать: у бумаги есть цена сессии day, а подтверждённого открытия нет
export function needOpens(quotes, opens, day) {
  return Object.keys(quotes).filter(s => nyParts(quotes[s].t).day === day && pos(opens?.[s]) === null).sort();
}

// Сессия ответа — самая поздняя дата среди цен: бумага без сделок сегодня остаётся со вчерашней датой и открытия не получает
export const sessionDay = quotes => Object.values(quotes).map(q => nyParts(q.t).day).sort().at(-1) ?? null;

// Насколько S&P 500 ниже максимума закрытий за год: дневной график (range=2y) → { p, dd, t, ends } или null. Нужен блоку «Всплеск покупок».
// ends — та же просадка на последнем закрытии каждого месяца: случай всплеска определяет конец его первого месяца, а не сегодняшний день
export function drawdown(body) {
  const r = body?.chart?.result?.[0], m = r?.meta, p = pos(m?.regularMarketPrice), ts = r?.timestamp ?? [], bars = (r?.indicators?.quote?.[0]?.close ?? []).map((v, i) => [v, ts[i]]).filter(x => pos(x[0]) !== null), c = bars.map(x => x[0]);
  if (p === null || c.length < 200) return null;
  const rel = (v, a) => Math.round((v / Math.max(v, ...a) - 1) * 1e4) / 1e4, ends = {};
  bars.forEach(([v, t], i) => { if (i >= 199 && pos(t) !== null) ends[nyParts(t).day.slice(0, 7)] = rel(v, c.slice(Math.max(0, i - 251), i + 1)); });
  return { p, dd: rel(p, c.slice(-252)), t: pos(m.regularMarketTime), ends };
}

// Сводка бота, которую принимает хранилище: известная версия, живой этап, дни по порядку, без лишних полей верхнего уровня
const FEED_KEYS = new Set(['v', 'built', 'stage', 'cap', 'stopped', 'bstop', 'hold', 'left', 'days', 'today', 'fpi', 'shadow']);
export function checkFeed(text) {
  let f;
  try { f = JSON.parse(text); } catch { return { ok: false, why: 'не JSON' }; }
  if (!f || typeof f !== 'object' || Array.isArray(f) || f.v !== 1 || f.stage !== 'live') return { ok: false, why: 'не сводка бота версии 1' };
  if (typeof f.built !== 'string' || Number.isNaN(Date.parse(f.built))) return { ok: false, why: 'нет built' };
  if (!(typeof f.cap === 'number' && f.cap > 0)) return { ok: false, why: 'нет cap' };
  const extra = Object.keys(f).filter(k => !FEED_KEYS.has(k));
  if (extra.length) return { ok: false, why: 'лишние поля: ' + extra.join(', ') };
  if (!Array.isArray(f.days) || f.days.length > 5000) return { ok: false, why: 'нет days' };
  for (let i = 0; i < f.days.length; i++) {
    const d = f.days[i];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d?.d ?? '') || !Number.isFinite(d.r) || !Array.isArray(d.tr)) return { ok: false, why: 'день ' + i };
    if (i && d.d <= f.days[i - 1].d) return { ok: false, why: 'дни не по порядку' };
  }
  return { ok: true, built: new Date(f.built).toISOString(), days: f.days.length };
}
