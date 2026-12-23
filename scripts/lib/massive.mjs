// Massive — последний запасной источник дневных баров (задание 23.12.2026, audit-840-massive-2026-12-23). Остальные запасные шаги (котировка Yahoo
// и Tiingo, lib/d0fill.mjs) закрывают один день: последний бар кэша обязан быть предыдущим торговым днём. Yahoo не отдал бар 22.12.2026 почти
// никому и на следующее утро; второе опоздание подряд оставило бы без цены почти всех, а отданный свежий день — дыру на вчерашнем. Massive
// отдаёт весь рынок за день одним запросом (GET /v2/aggs/grouped/…/{день}?adjusted=true, ≈ 12,6 тыс. строк, день выходит в 20:15 ET), поэтому
// добираются все пропущенные дни сразу: и между последним баром и нужным днём, и дыры внутри последних дней.
//
// Когда спрашивается (massiveFill → planDays): дня нет больше чем у MASSIVE.share бумаг (и не меньше чем у min) или нужного дня нет у бумаги,
// которой он обязателен (must: SPY и IWM; бумаги дня списка). В обычную ночь таких дней нет — ни запроса, ни строки журнала, ни записи файлов.
// Бесплатный план — 5 запросов в минуту на аккаунт (его делят обе сборки списка и справочник контура B): дни держатся в памяти запуска и второй
// раз не спрашиваются; больше пяти за минуту — пауза (wait) или отказ до следующего вызова.
//
// Годность дня решают строки, а не поле status (годный день бывает DELAYED): не меньше MASSIVE.minRows, есть SPY и IWM, сводка — за тот же день.
// Бар бумаги берётся, только если (проверки те же, что у остальных слоёв, — D0FILL.prevTol и maxJump):
//  - закрытие Massive за последний день перед дырой, который в кэше есть, совпадает с кэшем: та же бумага и та же шкала. Сводка — в шкале на
//    день запроса (сплиты и дивиденды акциями учтены задним числом), поэтому сплит внутри дыры виден здесь же: кэш ещё в старой шкале;
//  - известного сплита внутри дыры нет, объём дня не нулевой, скачок к предыдущему бару не больше maxJump.
// Минимум дня пишется в слой lows за каждый добранный день, в номинальной шкале этого дня (applyLows). Открытий нет, как и у других слоёв.
// Ключ — только в заголовке; тексты ошибок fetch в журнал не идут: недопустимый заголовок он цитирует целиком.
import { join } from 'node:path';
import { readPriceCache, writePriceCache } from './prices.mjs';
import { readJson } from './util.mjs';
import { nyWall } from './nytime.mjs';
import { isMarketClosed } from './calendar.mjs';
import { prevMarketDay, SIGNAL } from './intraday.mjs';
import { D0FILL, applyD0Lows } from './d0fill.mjs';

export const MASSIVE = {
  base: 'https://api.massive.com',
  minRows: 10000,          // меньше годных строк — день неполный (обычно 12,6 тыс.)
  perMinute: 5,            // запросов в минуту на аккаунт (бесплатный план)
  minuteMs: 61000,
  timeoutMs: 20000,        // сводка — 1,4 МБ
  budgetMs: D0FILL.budgetMs,   // весь вызов — как у Tiingo: список уходит до 22:20 ET, к вечернему плану бота
  failOff: 6,              // столько неудач подряд — дальше одна попытка раз в coolMs: сводка могла опоздать, а сбой — пройти
  coolMs: 10 * 60e3,
  share: 0.03,             // дня нет больше чем у этой доли бумаг — опоздал источник; остановленных и снятых с торгов — 0,2–0,4%
  listMin: 3,              // у бумаг дня списка (их 20–40) — ещё и не меньше чем у стольких: одна остановленная — не опоздание
  // Окно, в котором ищутся дыры, и потолок дней: столько последних баров хранит справочник контура B (SIGNAL.tailBars) и столько же смотрят
  // отсевы списка (сделка старше 10 рабочих дней отсеивается). Дыра глубже цену, просадку и минимум сделки не меняет. Списку — не больше
  // четырёх дней и дня сверки: пять запросов уходят сразу, без паузы в минуту.
  window: SIGNAL.tailBars,
  papersDays: 24,          // календарных дней подачи до дня списка, бумагам которых нужны те же дни (окно с праздниками)
};

// Состояние источника на запуск: загруженные дни, отметки времени запросов, неудачи, выключатель. wait — ждать, когда исчерпана минута
export const massiveSource = ({ key, base = MASSIVE.base, wait = false, fetchImpl = fetch, nowFn = Date.now,
  sleep = ms => new Promise(r => setTimeout(r, ms)), p = MASSIVE }) => ({ key: String(key ?? '').trim(), base: base.replace(/\/$/, ''), wait, fetchImpl, nowFn, sleep, p,
  days: new Map(), stamps: [], fails: 0, off: null, restMs: 0 });

// Ключ слоя списка: выключатель MASSIVE_LIST=1 (у сервера — строка в env, у GitHub — переменная репозитория) отдельно от ключа, который у
// юнита может быть уже заведён ради справочника контура B
export function massiveListKey(env, log = () => {}) {
  if (env.MASSIVE_LIST !== '1') return '';
  if (!env.MASSIVE_API_KEY) log('MASSIVE_LIST=1, а MASSIVE_API_KEY пуст — запасной источник Massive не работает');
  return env.MASSIVE_API_KEY || '';
}

// Тикер панели и символ Massive -> общий ключ. Класс акций у Massive через точку (BRK.B), у панели — и через дефис
export const massiveKey = t => String(t).trim().toUpperCase().replace(/[./]/g, '-');

// Ответ Massive -> { rows: Map ключ -> [закрытие, минимум | null, объём] } или { why }. Символы со строчной буквой — привилегированные
// (ALLpI): к верхнему регистру не приводятся, иначе ALLpI встал бы на место чужого ALLPI.
export function parseMassiveDay(j, day, p = MASSIVE) {
  const rows = new Map();
  let n = 0;
  for (const x of Array.isArray(j?.results) ? j.results : []) {
    if (typeof x?.T !== 'string' || !(Number.isFinite(x.c) && x.c > 0) || !(Number.isFinite(x.v) && x.v >= 0)) continue;
    n++;
    if (/^[A-Z0-9]+([.-][A-Z0-9]+)*$/.test(x.T)) rows.set(massiveKey(x.T), [x.c, Number.isFinite(x.l) && x.l > 0 && x.l <= x.c ? x.l : null, Math.round(x.v)]);
    // сводка за другой день дала бы всем чужие закрытия. Из метки берётся только день по Нью-Йорку: час у неё бывает разный (16:00, 20:00)
    if (x.T === 'SPY' && Number.isFinite(x.t) && Math.abs(x.t) < 8e15 && ![x.t, x.t - 1].some(t => nyWall(t).slice(0, 10) === day))
      return { why: `сводка за другой день (${nyWall(x.t).slice(0, 10)})` };
  }
  if (n < p.minRows) return { why: `неполный день: годных строк ${n}` };
  if (!rows.has('SPY') || !rows.has('IWM')) return { why: 'неполный день: нет SPY или IWM' };
  return { rows };
}

// Один запрос -> { rows } | { why, stop: дальше в этом вызове не спрашивать, off: и в этом запуске тоже }
async function fetchDay(src, day, ms) {
  try {
    const r = await src.fetchImpl(`${src.base}/v2/aggs/grouped/locale/us/market/stocks/${day}?adjusted=true`,
      { headers: { Authorization: `Bearer ${src.key}` }, signal: AbortSignal.timeout(ms) });
    if (r.status === 401) return { why: 'ключ не принят (HTTP 401)', off: true };
    if (r.status === 403) return { why: 'день не отдан (HTTP 403)' };           // до 20:15 ET или вне плана — ключ при этом годный
    if (r.status === 429) src.stamps = Array(src.p.perMinute).fill(src.nowFn());       // минуту выбрали другие сборки того же аккаунта — раньше следующей не спрашиваем
    if (!r.ok) return { why: r.status === 429 ? 'лимит (HTTP 429)' : `HTTP ${r.status}`, stop: true };
    return parseMassiveDay(await r.json(), day, src.p);
  } catch (e) { return { why: e?.name === 'TimeoutError' ? `нет ответа за ${Math.round(ms / 1000)} с` : `сбой запроса (${e?.cause?.code ?? e?.name ?? 'ошибка'})`, stop: true }; }
}

// Загрузить дни (уже загруженные не спрашиваются). -> { asked: число запросов, why: { день: почему не получен } }
async function loadDays(src, days) {
  const out = { asked: 0, why: {} }, t0 = src.nowFn(), p = src.p;
  for (const d of days) {
    if (src.days.has(d)) continue;
    if (src.off) { out.why[d] = src.off; break; }
    src.stamps = src.stamps.filter(t => src.nowFn() - t < p.minuteMs);
    if (src.stamps.length >= p.perMinute) {
      if (!src.wait) { out.why[d] = `${p.perMinute} запросов за минуту уже ушли`; break; }
      await src.sleep(p.minuteMs - (src.nowFn() - src.stamps[0]));
      src.stamps.shift();
    }
    const left = src.wait ? p.timeoutMs : p.budgetMs - (src.nowFn() - t0);
    if (left <= 0) { out.why[d] = `срок вызова ${Math.round(p.budgetMs / 1000)} с исчерпан`; break; }
    src.stamps.push(src.nowFn()); out.asked++;
    const r = await fetchDay(src, d, Math.min(p.timeoutMs, left));
    if (r.rows) { src.days.set(d, r.rows); src.fails = 0; continue; }
    out.why[d] = r.why;
    if (r.off) src.off = r.why;
    else if (++src.fails >= p.failOff) src.restMs = src.nowFn() + p.coolMs;
    if (r.stop || src.off || src.restMs > src.nowFn()) break;
  }
  return out;
}

// Каких дней не хватает -> { days: по возрастанию, не больше maxDays последних; anchor: день сверки — последний торговый день перед ними, который
// в рядах есть } или null. День после конца ряда у бумаги из must — пропуск сам по себе, если конец ряда не дальше maxDays (иначе сверить не с чем)
function planDays(dataDir, { syms, must, upTo, total, min, maxDays }, p) {
  const window = [];
  for (let d = isMarketClosed(upTo) ? prevMarketDay(upTo) : upTo; window.length < p.window; d = prevMarketDay(d)) window.unshift(d);
  const lack = new Map(window.map(d => [d, 0])), want = new Set();
  for (const sym of syms) {
    const s = readPriceCache(dataDir, sym)?.slice(-2 * p.window);
    if (!s?.length) continue;
    const have = new Set(s.map(r => r[0])), miss = window.filter(d => d > s[0][0] && !have.has(d)), tail = miss.filter(d => d > s.at(-1)[0]);
    for (const d of miss) lack.set(d, lack.get(d) + 1);
    if (must.has(sym) && tail.length <= maxDays) for (const d of tail) want.add(d);
  }
  const miss = window.filter(d => want.has(d) || (lack.get(d) >= min && lack.get(d) > total * p.share));
  if (!miss.length) return null;
  const days = miss.slice(-maxDays);
  let anchor = prevMarketDay(days[0]);
  while (miss.includes(anchor)) anchor = prevMarketDay(anchor);
  return { days, anchor };
}

const rnd4 = v => Math.round(v * 10000) / 10000;
// Ряд одной бумаги и загруженные дни -> { series, filled: [дни], why }. У бара внутри ряда adjclose — в базе ряда: множитель предыдущего бара
function fillSeries(s, days, at, splits, p) {
  const out = [...s], filled = [];
  let why = null;
  for (const d of days) {
    if (d <= s[0][0] || s.some(r => r[0] === d)) continue;
    const row = at(d);
    if (!row) { why = `нет строки за ${d}`; continue; }
    if (!(row[2] > 0)) { why = `объём 0 за ${d}`; continue; }
    const check = s.findLast(r => r[0] < d && at(r[0]));
    if (!check) { why = `сверить не с чем: в ряду нет дня из сводок до ${d}`; continue; }
    if (splits.some(x => x[0] > check[0] && x[0] <= d)) { why = `сплит между ${check[0]} и ${d}`; continue; }
    const c0 = at(check[0])[0];
    if (Math.abs(c0 / check[1] - 1) > p.prevTol) { why = `закрытие ${check[0]}: Massive ${rnd4(c0)}, в кэше ${check[1]} — другая бумага или шкала`; continue; }
    const i = out.findLastIndex(r => r[0] < d), prev = out[i], jump = row[0] / prev[1] - 1;
    if (Math.abs(jump) > p.maxJump) { why = `скачок ${(jump * 100).toFixed(0)}% к ${prev[0]}`; continue; }
    out.splice(i + 1, 0, [d, rnd4(row[0]), rnd4(row[0] * (prev[1] > 0 && prev[2] > 0 ? prev[2] / prev[1] : 1)), row[2]]);
    filled.push(d);
  }
  return { series: out, filled, why };
}

// Добрать бумагам syms дни, которых не хватает, по день upTo. must — бумаги, у которых день upTo обязателен; min — при скольких бумагах без одного и того
// же дня он считается пропущенным у источника (доля — p.share от total); splits — сплиты по тикерам (по умолчанию — из копии данных); lowsNeed(день) — Set
// бумаг, которым нужен минимум дня (по умолчанию — всем); also — бумаги, которым полученные дни тоже добираются, но спрашивать ради них не нужно.
// -> null (добирать нечего и не спрашивали) или { days, anchor, asked, why, filled: { тикер: [дни] }, closes: { тикер: закрытие последнего добранного
// дня }, rejected: { тикер: почему }, lows, off }
export async function massiveFill(dataDir, src, { syms, upTo, must = [], also = [], total = null, min = 1, maxDays = MASSIVE.perMinute - 1, splits = null, lowsNeed = null }) {
  const list = [...new Set([...syms, ...must])];
  const plan = src.off || src.restMs > src.nowFn() ? null : planDays(dataDir, { syms: list, must: new Set(must), upTo, total: total ?? list.length, min, maxDays }, src.p);
  const got = plan ? await loadDays(src, [plan.anchor, ...plan.days.toReversed()]) : { asked: 0, why: {} };
  // уже загруженные дни — в ряды всякий раз: новый ответ Yahoo с той же дырой стирает добранный бар (mergeSeries)
  const days = [...src.days.keys()].filter(d => d <= upTo).sort(), known = splits ?? readJson(join(dataDir, 'prices', '_splits.json'), {});
  const out = { days: plan?.days ?? [], anchor: plan?.anchor ?? null, ...got, filled: {}, closes: {}, rejected: {}, lows: 0, off: src.off, rest: src.restMs > src.nowFn() ? src.fails : 0 }, lows = {};
  if (days.length) for (const sym of new Set([...list, ...also])) {
    const s = readPriceCache(dataDir, sym), at = d => src.days.get(d)?.get(massiveKey(sym));
    if (!s?.length) continue;
    const r = fillSeries(s, days, at, known[sym] ?? [], D0FILL);
    if (r.why) out.rejected[sym] = r.why;
    if (r.filled.length) { writePriceCache(dataDir, sym, r.series); out.filled[sym] = r.filled; out.closes[sym] = r.series.find(x => x[0] === r.filled.at(-1))[1]; }
    // минимум — и бумаге, у которой запасной бар пропущенного дня уже лежал (от прогона GitHub, без минимума), если это тот же бар; за день сверки
    // — нет: он первый из загруженных, минимума накануне при нём не было бы
    for (const d of days) {
      const row = at(d), bar = r.series.find(x => x[0] === d);
      if (row?.[1] && bar && (r.filled.includes(d) || src.days.has(prevMarketDay(d))) && Math.abs(row[0] / bar[1] - 1) <= D0FILL.prevTol) (lows[d] ??= {})[sym] = [row[1], src.days.get(prevMarketDay(d))?.get(massiveKey(sym))?.[1] ?? null];
    }
  }
  for (const [d, m] of Object.entries(lows)) out.lows += applyD0Lows(dataDir, d, prevMarketDay(d), m, lowsNeed ? lowsNeed(d) : new Set(Object.keys(m)), known);
  return out.asked || Object.keys(out.filled).length || Object.keys(got.why).length ? out : null;
}

// Строка журнала по итогу massiveFill
export function massiveNote(r) {
  const some = (a, n, f) => `${a.slice(0, n).map(f).join(', ')}${a.length > n ? '…' : ''}`, got = Object.keys(r.filled), rej = Object.entries(r.rejected), why = Object.entries(r.why);
  const byDay = new Map(); for (const ds of Object.values(r.filled)) for (const d of ds) byDay.set(d, (byDay.get(d) ?? 0) + 1);
  return `бары Massive${r.days.length ? ` (пропущены ${r.days.join(', ')}; сверка по ${r.anchor}; запросов ${r.asked})` : ''}: `
    + (got.length ? `${[...byDay].sort().map(([d, n]) => `${d} — у ${n}`).join(', ')} (${some(got, 6, t => `${t} ${r.closes[t]}`)})` : 'не взяты ни у кого')
    + (rej.length ? `; не взят у ${rej.length} (${rej.slice(0, 4).map(([t, w]) => `${t}: ${w}`).join('; ')}${rej.length > 4 ? '…' : ''})` : '')
    + (why.length ? `; не получены ${why.map(([d, w]) => `${d} — ${w}`).join(', ')}` : '')
    + (r.off ? `; до конца запуска не спрашиваю: ${r.off}` : r.rest ? `; ${r.rest} неудач подряд — следующая попытка через ${MASSIVE.coolMs / 60e3} минут` : '');
}
