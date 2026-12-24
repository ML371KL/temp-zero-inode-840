// Живой слой: часы биржи и цены дня. Чистые функции без DOM и сети — их проверяет scripts/selftest.mjs.
import { isMarketClosed, mocCutoffEt } from './calendar.js';

const NY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
export function nyNow(ms) {
  const p = Object.fromEntries(NY.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
// Минута дня Нью-Йорка → момент времени. Сдвиг зоны берётся у самой даты: зимой −5, летом −4
export function nyMoment(day, min) {
  const guess = Date.parse(day + 'T00:00:00Z') + (min + 300) * 60000, n = nyNow(guess);
  return guess + ((min - n.min) + (n.day < day ? 1440 : 0)) * 60000;
}
export const OPEN_MIN = 570;
export const closeMin = day => (mocCutoffEt(day) === '12:50' ? 780 : 960);
const closes = new Map(), closeAt = day => { let t = closes.get(day); if (t === undefined) closes.set(day, t = nyMoment(day, closeMin(day))); return t; };
// Часы биржи для дня торгов: before — до открытия, open — идут, after — закрыты в этот день, past — день прошёл
export function session(day, ms) {
  const n = nyNow(ms), close = closeMin(day);
  const phase = isMarketClosed(day) ? 'closed' : n.day < day ? 'before' : n.day > day ? 'past' : n.min < OPEN_MIN ? 'before' : n.min < close ? 'open' : 'after';
  return { phase, short: close === 780, openAt: nyMoment(day, OPEN_MIN), closeAt: nyMoment(day, close), left: n.day === day ? close - n.min : null };
}

const pos = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
export const ySym = t => String(t).replace(/[./]/g, '-');

// Ответ источника → котировки сессии day. Цена другой даты не годится. Состояние торгов (st) НЕ проверяется: запасной путь его не
// знает, а вечером оно меняется на «закрыто» — и то и другое прятало живые столбцы целиком (разбор 24.12.2026).
export function pickQuotes(body, day) {
  // открытие — только с воркера панели (ответ с полем day): он берёт его из внутридневного графика. Прежний воркер отдаёт дневной бар, а в нём
  // и на пути графика бывает вчерашнее открытие (24.12.2026: TSM 339,53 вместо 349,91), поэтому с запасного пути берутся одни цены
  const out = {}, sure = body?.day === day;
  for (const [s, q] of Object.entries(body?.quotes ?? {})) {
    if (!q || !pos(q.p) || !pos(q.t)) continue;
    const at = nyNow(q.t * 1000);
    if (at.day !== day || at.min < OPEN_MIN) continue;
    out[s] = { p: q.p, t: q.t, o: sure && pos(q.o) ? q.o : null };
  }
  return out;
}

// Память дня: открытие не теряется, последнее слово за воркером панели. Цена — самая свежая по
// времени сделки. seen — когда источник ответил по бумаге, at — когда он ответил последний раз хоть по одной
export function mergeDay(mem, day, quotes, seen = 0) {
  const m = mem?.day === day ? { day, at: mem.at ?? 0, o: { ...mem.o }, q: { ...mem.q } } : { day, at: 0, o: {}, q: {} };
  if (Object.keys(quotes).length) m.at = Math.max(m.at, seen);
  for (const [s, x] of Object.entries(quotes)) {
    if (x.o !== null) m.o[s] = x.o;
    // у другого источника та же последняя сделка бывает на секунду раньше: цена остаётся прежней, но источник по бумаге отвечает
    const old = m.q[s], last = Math.max(seen, old?.seen ?? 0);
    m.q[s] = !old || x.t >= old.t ? { p: x.p, t: x.t, seen: last } : { ...old, seen: last };
  }
  return m;
}
// Ответ воркера → память дня. fresh = false: воркер отдал запас (stale), источник молчит; момент цен — body.at, а не «сейчас»
// Застывшие котировки — то же молчание. IWM торгуется каждую секунду, и время её последней сделки — настоящее время цен: 24.12.2026 с 09:30 до
// 10:00 она отставала от ответа источника на 2 с (медиана), не больше чем на 6 с. Минута — запас в десять раз
export const FROZEN_MS = 60000;
export function takeAnswer(mem, day, body, nowMs) {
  const q = pickQuotes(body, day), beat = q.IWM ? q.IWM.t * 1000 : null;
  let at = Math.min(nowMs, (pos(body?.at) ? body.at : 0) * 1000), fresh = !body?.stale;
  if (beat !== null && Math.min(at, closeAt(day)) - beat > FROZEN_MS) { at = beat; fresh = false; }
  return { mem: mergeDay(mem, day, q, at), n: Object.keys(q).length, fresh };
}
// Цена бумаги в один момент с остальными. Источник перестал отвечать по ней одной — цена гаснет: старая цена IWM рядом со свежей ценой
// бумаги дала бы неверный «к IWM» и неверный итог дня. Молчат все сразу — цены остаются, их время говорит строка под таблицей
export const SYNC_MS = 180000;
export function pxNow(mem, sym) {
  const q = mem?.q?.[ySym(sym)];
  // цена, виденная после закрытия, окончательная: вечером опрос раз в 5 минут, и один неполный ответ не должен её гасить
  return q && Math.min(mem.at ?? 0, closeAt(mem.day)) - (q.seen ?? 0) <= SYNC_MS ? q.p : null;
}
// Из сохранённого в браузере берутся только открытия этого же дня
export function restoreDay(text, day) {
  try {
    const m = JSON.parse(text);
    if (m?.day !== day || !m.o) return null;
    return { day, at: 0, o: Object.fromEntries(Object.entries(m.o).filter(([, v]) => pos(v))), q: {} };
  } catch { return null; }
}

// Строка списка: вход (открытие), цена сейчас, изменение и перевес к IWM. why — почему чего-то нет, словами для подсказки
export function liveRow(mem, sym, bench = {}) {
  const s = ySym(sym), p = pxNow(mem, s), o = mem?.o?.[s];
  const io = bench.open ?? mem?.o?.IWM, ip = pxNow(mem, 'IWM');
  if (p === null) return { in: pos(o) ? o : null, now: null, chg: null, ex: null, why: mem?.q?.[s] ? 'источник не отвечает по этой бумаге' : 'сделок сегодня ещё не видно' };
  if (!pos(o)) return { in: null, now: p, chg: null, ex: null, why: 'ждём цену открытия' };
  const chg = p / o - 1;
  if (!pos(io) || !pos(ip)) return { in: o, now: p, chg, ex: null, why: pos(io) ? 'нет свежей цены IWM' : 'ждём открытие IWM' };
  return { in: o, now: p, chg, ex: chg - (ip / io - 1), why: null };
}

// Изменение IWM от его открытия — для дня, когда у бота нет хеджа
export function iwmChange(mem) { const o = mem?.o?.IWM, p = pxNow(mem, 'IWM'); return pos(o) && pos(p) ? p / o - 1 : null; }

// Жива ли сводка бота. Читатель книги (ops/panel840-botfeed, таймер) переписывает файл не реже раза в полчаса по будням 09:00–17:00 и ещё в
// 17:06, 18:06 и 21:06 по Нью-Йорку. built старше последнего такого запуска на 45 минут — читатель или отправка встали
const prevDay = d => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
export function feedLate(built, nowMs, slackMin = 45) {
  let { day, min } = nyNow(nowMs - 120000);
  for (let i = 0; i < 7; i++, day = prevDay(day), min = 1439) {
    const w = new Date(day + 'T00:00:00Z').getUTCDay();
    const run = w === 0 || w === 6 ? null : min >= 1266 ? 1266 : min >= 1086 ? 1086 : min >= 1026 ? 1026 : min >= 540 ? Math.min(min, 1019) : null;
    if (run !== null) return !(Date.parse(built) >= nyMoment(day, run) - slackMin * 60000);
  }
  return true;
}
