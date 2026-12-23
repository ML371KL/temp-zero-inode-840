// Синхронизация цен. Yahoo — первичный, Stooq — резерв (без обхода антибота).
// Кэш замещается полной историей (adjclose пересчитывается задним числом после дивидендов —
// инкрементальная дозапись дала бы разрыв на стыке). При деградации свежего ответа
// (короче половины кэша) сохраняется старый кэш — защита от глюков и потери делистнутых.
// Ответ, который кончается раньше кэша на один–три бара, последних баров кэша не стирает, если стык с ответом согласован (lib/prices.mjs,
// cachedTail): вечером 19.11.2026 Yahoo у ~30 бумаг не отдавал бар дня, записанный прогоном после закрытия, и он пропадал из ветки data.
// Режимы:
//   --mode daily     — SPY + тикеры с покупками P за последние 25 месяцев + повтор missing
//   --mode backfill  — все тикеры вселенной без кэша (резюмируемо, с бюджетом времени)
//   --opens-only     — только prices/_opens.json.gz (открытия дней входа D+1) для тикеров с
//                      покупками с даты --since (по умолчанию OPENS_FROM); кэш цен, справочники
//                      и состояние не трогаются — для локального прогона и разовой догрузки
// Открытия и закрытия дней входа пишутся в том же проходе из того же ответа Yahoo (lib/opens.mjs).
// Бар торгового дня, который ещё не закрыт (до 16:10 по Нью-Йорку, в сокращённый день — до 13:10), не пишется ни в кэш, ни в
// открытия: прогон в торговые часы оставлял в ветке data цену и объём середины сессии (lib/session.mjs). --now ISO — подставные
// часы для проверки.
// Использование: node scripts/prices.mjs --mode daily|backfill [--data data] [--time-budget-min N]
import { readJson, writeJson, isoToday, addDaysIso } from './lib/util.mjs';
import { fetchTickerRef } from './lib/edgar.mjs';
import { OPENS_FROM, OPENS_BENCH, readOpens, writeOpens, pickOpens, mergeOpens, dailyQueue, latestFilingDays, volumesOf } from './lib/opens.mjs';
import { fetchYahooDaily, fetchStooqDaily, readPriceCache, writePriceCache, hasPriceCache, listedThrough, cachedTail } from './lib/prices.mjs';
import { fetchSymbolRanges, writeSymbolRanges, loadSymbolRanges } from './lib/symbols.mjs';
import { loadAllTrades, loadTickerRef, resolveTicker, classFetchTickers, issuerCategory, plausibleTicker, exchangeCounts } from './lib/universe.mjs';
import { openBarDay, dropOpenBars } from './lib/session.mjs';
import { nyWall } from './lib/nytime.mjs';
import { benchLack, couldList, fillD0FromTiingo, d0FillNote, fillD0FromQuotes, quoteFillNote, applyD0Lows } from './lib/d0fill.mjs';
import { MASSIVE, massiveListKey, massiveSource, massiveFill, massiveNote } from './lib/massive.mjs';
import { prevMarketDay } from './lib/intraday.mjs';
import { isNonCommon } from './lib/gates.mjs';
import { MORNING } from './lib/morning.mjs';
import { join } from 'node:path';

const args = process.argv.slice(2);
function argVal(name, def) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; }
const DATA = argVal('--data', 'data');
const MODE = argVal('--mode', 'daily');
const BUDGET_MS = Number(argVal('--time-budget-min', '300')) * 60000;
const started = Date.now();
const FROM = '2014-01-01'; // запас в 2 года до 2016 — для просадки от 52-недельного максимума

const OPENS_ONLY = args.includes('--opens-only');
const OPENS_SINCE = argVal('--since', OPENS_FROM);
// Часы для правила незакрытого бара: момент проверки — получение ответа по каждой бумаге (прогон может перейти через закрытие)
const NOW_FIXED = argVal('--now', null) ? Date.parse(argVal('--now', null)) : null;
if (NOW_FIXED !== null && !Number.isFinite(NOW_FIXED)) throw new Error('--now: нужен момент времени в ISO, например 2026-11-18T11:00:00-05:00');
const nowMs = () => NOW_FIXED ?? Date.now();

// Свежий справочник тикеров сохраняется для compute. В режиме --opens-only берётся имеющийся:
// локальный прогон ничего в каталоге данных, кроме файла открытий, менять не должен.
const ref = OPENS_ONLY ? loadTickerRef(DATA) : await fetchTickerRef();
if (!OPENS_ONLY) writeJson(join(DATA, 'reference', 'tickers.json'),
  Object.fromEntries([...ref.entries()]), false);

// Реестр биржевых символов с датами (lib/symbols.mjs). Справочник SEC знает только живые
// компании, поэтому у делистнутого эмитента ни биржу, ни принадлежность тикера проверить
// нечем — этим и пользуется подмена данных. Сбой загрузки не критичен: остаётся прежний кэш.
if (!OPENS_ONLY) try {
  const fresh = await fetchSymbolRanges();
  const n = Object.keys(fresh).length;
  if (n < 10000) throw new Error(`подозрительно мало символов (${n}) — кэш сохранён`);
  writeSymbolRanges(DATA, fresh);
  console.log(`[prices] реестр символов обновлён: ${n}`);
} catch (e) {
  console.log(`[prices] реестр символов не обновлён (${e.message})`);
}
const symRanges = loadSymbolRanges(DATA);
console.log(`[prices] символов в реестре: ${Object.keys(symRanges ?? {}).length}`);

const statePath = join(DATA, 'prices', '_state.json');
const state = readJson(statePath, { missing: {} });
const splitsPath = join(DATA, 'prices', '_splits.json');
const splits = readJson(splitsPath, {});
let stooqDown = false; // per-run: челлендж может исчезнуть, проверяем каждый прогон заново

const { trades } = loadAllTrades(DATA);
const today = NOW_FIXED !== null ? new Date(NOW_FIXED).toISOString().slice(0, 10) : isoToday();
const recentCut = addDaysIso(today, -760); // ~25 месяцев: открытые 24м окна бэктеста

// Кандидаты: тикеры эмитентов с покупками P (вся вселенная кроме OTC)
const all = new Map(); // ticker -> { recent: bool, fd: [даты подач покупок с OPENS_FROM] }
for (const r of trades) {
  if (r.code !== 'P') continue;
  if (issuerCategory(r, ref, symRanges) === 'otc') continue;
  const t = resolveTicker(r, ref);
  if (!plausibleTicker(t)) continue;
  // у эмитента с несколькими листингами класс строки выбирает compute по закрытию дня сделки (lib/universe.mjs, resolveClass;
  // задание 09.12.2026, Б1): нужны ряды всех его обыкновенных листингов, а не только первого из справочника
  for (const x of [t, ...classFetchTickers(r, ref, symRanges)]) {
    if (!plausibleTicker(x)) continue;
    const e = all.get(x) ?? { recent: false, fd: [], last: '' };
    if (r.fdate >= recentCut) e.recent = true;
    if (r.fdate > e.last) e.last = r.fdate;
    if (r.fdate >= OPENS_FROM) e.fd.push(r.fdate);   // для отбора дней входа D+1
    all.set(x, e);
  }
}

// SPY — общий бенчмарк, IWM — бенчмарк для small/micro (без него альфа завышается почти
// вдвое: Lakonishok & Lee 2001, 7.8% -> 4.8% после контроля размера)
const BENCHMARKS = ['SPY', 'IWM'];

// Ряд без колонки объёма — наследие схемы v1; объём нужен для прокси размера компании
const needsVolume = t => {
  const c = readPriceCache(DATA, t);
  return c && (c.length === 0 || c[c.length - 1][3] === null || c[c.length - 1][3] === undefined);
};

// Ряд оборвался, а по реестру символ ещё торгуется — это не делистинг, а просто не
// обновлявшийся кэш: в режиме daily берутся только тикеры с покупками за 25 месяцев.
// Движок такие ряды принимал за делистнутые и закрывал по ним позиции по старой цене.
// Дозагружаем их порциями, начиная с самых устаревших.
const STALE_DAYS = 20;
const STALE_PER_RUN = 150;
function staleTickers() {
  const out = [];
  const cut = addDaysIso(today, -STALE_DAYS);
  for (const t of all.keys()) {
    if (!hasPriceCache(DATA, t)) continue;
    const c = readPriceCache(DATA, t);
    const last = c?.length ? c[c.length - 1][0] : null;
    if (!last || last >= cut) continue;
    const through = listedThrough(symRanges, t);
    if (through === null || through < cut) continue;   // реестр подтверждает делистинг
    out.push([t, last]);
  }
  out.sort((a, b) => a[1] < b[1] ? -1 : 1);
  return out.slice(0, STALE_PER_RUN).map(x => x[0]);
}

const opens = readOpens(DATA);
let list;
if (OPENS_ONLY) {
  list = [...OPENS_BENCH, ...[...all.entries()].filter(([, v]) => v.fd.some(d => d >= OPENS_SINCE)).map(([t]) => t).sort()];
} else if (MODE === 'daily') {
  // Очередь: бенчмарки, затем бумаги двух последних дней подачи (утренний список и счётчик D+1), затем остальные.
  // До 11.2026 новые тикеры шли в конце: при исчерпании бюджета (2 раза из 86 прогонов) у бумаги без ряда
  // не было оборота, и она молча выпадала из списка. Сканер устаревших рядов (9 мин 28.09.2026) — после основного прохода.
  list = dailyQueue(all, BENCHMARKS, latestFilingDays(trades));
  // Повторные попытки по missing: не чаще раза в 7 дней, не более 4 попыток
  for (const [t, m] of Object.entries(state.missing)) {
    if (all.has(t) && m.tries < 4 && (!m.last || m.last < addDaysIso(today, -7))) list.push(t);
  }
} else {
  // backfill: тикеры без кэша и кэши без объёма — в алфавитном порядке (детерминированный резюм)
  list = [...BENCHMARKS, ...[...all.keys()].sort()].filter(t => !hasPriceCache(DATA, t) || needsVolume(t));
}
list = [...new Set(list)];
const LIMIT = Number(argVal('--limit', '0'));
if (LIMIT > 0) list = list.slice(0, LIMIT); // дымовые прогоны
console.log(`[prices] режим ${MODE}: кандидатов ${list.length}`);

let ok = 0, kept = 0, miss = 0, budgetOut = false;
let openCut = 0, openCutDay = null;   // сколько рядов пришло с баром незакрытого дня (бар не записан)
const tailKept = [];                  // тикеры, чей ответ кончился раньше кэша: последние бары кэша сохранены (cachedTail)
// Бар незакрытого торгового дня из ответа убирается до записи: ряд, пары открытий и минимумы (lib/session.mjs)
const closedOnly = res => {
  const day = openBarDay(nowMs()), out = dropOpenBars(res, day);
  if (out !== res) { openCut++; openCutDay = day; }
  return out;
};
let staleQueued = MODE !== 'daily' || OPENS_ONLY;   // устаревшие ряды встают в очередь после основного прохода
// Гигиена ценового слоя: сколько рядов отвергнуто как чужой инструмент и сколько
// одиночных «залётных» баров снято фильтром. Числа уходят в _quality.json и в meta.json,
// чтобы порча данных была видна на панели, а не только в логе прогона.
const quality = { rejectedMeta: {}, droppedBars: 0, dirtySeries: 0, exchanges: {} };
// Котировки из меты ответов Yahoo (parseYahooChart → quote) и сплиты — для запасного бара D0 после прохода (lib/d0fill.mjs)
const quotes = new Map();
for (let qi = 0; qi < list.length || !staleQueued; qi++) {
  if (qi >= list.length) {
    staleQueued = true;
    const queued = new Set(list);
    const stale = staleTickers().filter(t => !queued.has(t));
    if (!stale.length) break;
    console.log(`[prices] устаревших рядов при живом листинге: ${stale.length} — дозагружаем`);
    list.push(...stale);
  }
  const t = list[qi];
  if (Date.now() - started > BUDGET_MS) { budgetOut = true; break; }
  let res, fromYahoo = true;
  try { res = await fetchYahooDaily(t, FROM); }
  catch (e) { console.log(`[prices] ${t}: сеть (${e.message}) — пропуск`); continue; }
  if (res.rejected) {
    quality.rejectedMeta[t] = res.rejected;
    console.log(`[prices] ${t}: ответ не про американскую бумагу (${res.rejected}) — ряд отвергнут`);
  }
  res = closedOnly(res);
  if (res.quote) quotes.set(t, { quote: res.quote, splits: res.splits ?? [], lows: res.lows ?? [] });
  if (OPENS_ONLY) {
    if (res.ohlc) { mergeOpens(opens, t, pickOpens(res.ohlc, all.get(t)?.fd, { all: OPENS_BENCH.includes(t), vol: volumesOf(res.series) })); ok++; }
    else miss++;
    continue;
  }
  if (res.missing && !stooqDown) {
    fromYahoo = false;
    // Резерв Stooq: пробуем; HTML-челлендж = источник закрыт, больше не трогаем в этом прогоне
    try {
      const s = await fetchStooqDaily(t, FROM);
      if (s.down) { stooqDown = true; console.log('[prices] stooq: антибот-челлендж, резерв недоступен'); }
      else if (s.series) res = closedOnly(s);
    } catch { /* резерв необязателен */ }
  }
  if (res.series) {
    const cached = readPriceCache(DATA, t);
    if (cached && res.series.length < cached.length * 0.5) {
      kept++;
      console.log(`[prices] ${t}: свежий ряд подозрительно короткий (${res.series.length} < ${cached.length}/2) — кэш сохранён`);
    } else {
      if (res.dropped) { quality.droppedBars += res.dropped; quality.dirtySeries++; }
      if (res.exchange) quality.exchanges[res.exchange] = (quality.exchanges[res.exchange] ?? 0) + 1;
      // Ответ кончается раньше кэша на один–три бара — эти бары кэша остаются (стык сверен, правило cachedTail); бар незакрытого дня
      // не держим, как и не пишем
      const od = openBarDay(nowMs());
      const tail = cachedTail(cached, res.series, { asOf: nyWall(nowMs()).slice(0, 10) }).filter(r => !od || r[0] < od);
      if (tail.length) tailKept.push(t);
      writePriceCache(DATA, t, tail.length ? [...res.series, ...tail] : res.series);
      // Открытия дней входа — только из ответа Yahoo, из которого пришёл и сам ряд
      if (fromYahoo && res.ohlc) mergeOpens(opens, t, pickOpens(res.ohlc, all.get(t)?.fd, { all: OPENS_BENCH.includes(t), vol: volumesOf(res.series) }));
      // Сплиты обновляются только по ответу Yahoo: у резервного источника их нет, и «пусто»
      // от него стёрло бы известные коэффициенты, сломав сопоставление цен сделок
      if (fromYahoo) {
        if (res.splits?.length) splits[t] = res.splits;
        else delete splits[t];
      }
      ok++;
    }
    delete state.missing[t];
  } else {
    miss++;
    const m = state.missing[t] ?? { tries: 0 };
    m.tries++; m.last = today;
    state.missing[t] = m;
  }
}

// Запасной бар D0 (lib/d0fill.mjs, задание 18.12.2026): у бумаг последнего дня подачи, которым Yahoo отдал ряд без бара D0, бар берётся из
// котировки того же ответа (слой 1, без запросов), а что не закрыто — у Tiingo (слой 2, с TIINGO_TOKEN) — тот же шаг, что у ночной сборки
// сервера (scripts/vps/morning-build.mjs). Иначе бумага была бы только в одном из двух
// списков, а бот торгует их пересечение. Бумаги — как план докачки сервера (compute.mjs --plan): покупки дня подачи от MORNING.minVal в
// обыкновенных акциях, тикер строки и кандидаты в класс; кого из них спрашивать, решает общий отбор lib/d0fill.mjs (оборот и цена по D−1).
// D0 — как d0Of в compute.mjs: последний бар SPY не позже дня подачи и не старше четырёх дней, поэтому запасной бар сначала берут сами SPY и
// IWM (benchLack; задание 22.12.2026): без бара дня у SPY D0 стал бы прошлым днём, а бар за него есть у всех. Незакрытый день не трогаем
// (правило lib/session.mjs). Без TIINGO_TOKEN работает только слой 1. Слой 3 — сводки рынка Massive (lib/massive.mjs), если он включён
// (MASSIVE_LIST=1 и ключ): все пропущенные дни, а не только D0, — тот же шаг с теми же порогами, что у сервера (massiveDays там же).
const TIINGO_TOKEN = process.env.TIINGO_TOKEN ?? '';
// Повтор сорвавшихся запросов к Tiingo: у сервера есть круги дозапроса, у GitHub — один вызов; повтор один, через паузу (ревью 1, находка 4)
const D0_RETRY_MS = Number(process.env.D0_RETRY_MS ?? 45000);
let tiingoOff = false;                // выключатель Tiingo (429, 401/403, срок) — общий для бенчмарков и бумаг дня
// Запасной бар d0 бумагам need, у которых его нет; d0Trades — бумаги со сделкой в день D0 (им нужен минимум дня)
async function fillD0(need, d0, prev, { d0Trades = new Set(), where = '' } = {}) {
  const q = fillD0FromQuotes(DATA, quotes, need, d0, prev);
  console.log(`[prices] ${where}${quoteFillNote(q, need.length)}`);
  let lows = applyD0Lows(DATA, d0, prev, q.lows, d0Trades);
  let rest = need.filter(t => !q.filled.includes(t));
  for (let round = 1; rest.length && TIINGO_TOKEN && !tiingoOff; round++) {
    const r = await fillD0FromTiingo(DATA, rest, d0, prev, { token: TIINGO_TOKEN });
    console.log(`[prices] ${where}${round > 1 ? 'повтор: ' : ''}${d0FillNote(r, rest.length)}`);
    lows += applyD0Lows(DATA, d0, prev, r.lows, d0Trades);
    rest = Object.keys(r.failed);                      // сбои сети и 5xx; после выключателя (429, 401/403, срок) повтора нет
    tiingoOff = !!r.off;
    if (tiingoOff || !rest.length || round === 2) break;
    await new Promise(res => setTimeout(res, D0_RETRY_MS));
  }
  if (lows) console.log(`[prices] минимум дня D0 из запасного источника записан у ${lows} бумаг (гейт «скидка к рынку»)`);
}
const MASSIVE_KEY = massiveListKey(process.env, m => console.log(`[prices] ${m}`));
const massive = MASSIVE_KEY ? massiveSource({ key: MASSIVE_KEY, base: process.env.MASSIVE_URL || MASSIVE.base, wait: true }) : null;
// Бумагам syms — пропущенные дни по day из сводок Massive; не отдано — один повтор через минуту (лимит — на аккаунт, 5 запросов в минуту).
// tradesOn(день) — бумаги со сделкой в этот день: им нужен минимум дня; also — бумаги прошлых дней подачи: полученные дни добираются и им — иначе D0
// их списка по SPY становится добранным днём, а у них самих его нет (ряд замещён ответом с дырой)
async function massiveDays(syms, day, { min = MASSIVE.listMin, where = '', tradesOn = () => new Set(), also = [] } = {}) {
  for (let round = 1; massive && round <= 2; round++) {
    const r = await massiveFill(DATA, massive, { syms, upTo: day, must: syms.filter(t => !(readPriceCache(DATA, t) ?? []).some(x => x[0] === day)), also, min, splits, lowsNeed: tradesOn });
    if (!r) return;
    console.log(`[prices] ${where}${round > 1 ? 'повтор: ' : ''}${massiveNote(r)}`);
    if (!Object.keys(r.why).length || r.off || round === 2) return;
    await new Promise(res => setTimeout(res, Number(process.env.D0_RETRY_MS ?? MASSIVE.minuteMs)));
  }
}
if (MODE === 'daily' && !OPENS_ONLY) {
  // Сбой шага прогон не роняет: бумаги без бара остаются «без цены», как до правки (ревью 1, находка 8)
  try {
    const fd = latestFilingDays(trades, 1)[0];
    if (fd && openBarDay(nowMs()) !== fd) {
      if (benchLack(DATA, fd).length) await fillD0(benchLack(DATA, fd), fd, prevMarketDay(fd), { where: 'бенчмарки: ' });
      await massiveDays(OPENS_BENCH, fd, { min: 1, where: 'бенчмарки: ' });
      if (benchLack(DATA, fd).includes('SPY')) {
        const why = `СПИСОК ПО ЦЕНАМ ПРОШЛОГО ДНЯ — бара SPY за день подачи ${fd} нет ни в ряду Yahoo, ни из запасных источников: D0 списка — ${readPriceCache(DATA, 'SPY')?.findLast(x => x[0] <= fd)?.[0] ?? 'нет'}`;
        console.log(`::warning::${why}`);
        console.log(`[prices] ВНИМАНИЕ: ${why}`);
      }
    }
    const spyS = readPriceCache(DATA, 'SPY') ?? [];
    const iD = fd ? spyS.findLastIndex(x => x[0] <= fd) : -1;
    const d0 = iD > 0 && spyS[iD][0] >= addDaysIso(fd, -4) ? spyS[iD][0] : null;
    if (d0 && openBarDay(nowMs()) !== d0) {
      const prev = spyS[iD - 1][0];
      const day = new Set(), past = new Set(), tradesOn = new Map();   // бумаги дня и прошлых дней; дата сделки -> бумаги дня (минимум — гейту «скидка к рынку»)
      for (const r of trades) {
        if (r.code !== 'P' || r.fdate > fd || r.fdate < addDaysIso(fd, -MASSIVE.papersDays) || !(r.val >= MORNING.minVal) || isNonCommon(r.sec)) continue;
        if (issuerCategory(r, ref, symRanges) === 'otc') continue;
        for (const x of [resolveTicker(r, ref), ...classFetchTickers(r, ref, symRanges)]) if (plausibleTicker(x)) {
          if (r.fdate !== fd) { past.add(x); continue; }
          day.add(x);
          (tradesOn.get(r.tdate) ?? tradesOn.set(r.tdate, new Set()).get(r.tdate)).add(x);
        }
      }
      const need = [...day].filter(t => !(readPriceCache(DATA, t) ?? []).some(x => x[0] === d0));
      if (need.length) await fillD0(need, d0, prev, { d0Trades: tradesOn.get(d0) });
      await massiveDays([...day].filter(t => couldList(DATA, t)), d0, { tradesOn: d => tradesOn.get(d) ?? new Set(), also: past });
    }
  } catch (e) {
    // аннотация GitHub Actions: сбой видно в сводке прогона, а не только в журнале шага (повторное ревью 1, б)
    console.log(`::warning::Запасной бар D0: сбой шага (${String(e.message).replace(/[\r\n]+/g, ' ')}) — бумаги без бара остаются «без цены»`);
    console.log(`[prices] запасной бар D0: сбой шага (${e.message}) — бумаги без бара остаются «без цены»`);
  }
}

writeOpens(DATA, opens, today);
const nOpens = Object.values(opens.t).reduce((a, d) => a + Object.keys(d).length, 0);
console.log(`[prices] открытия: ${Object.keys(opens.t).length} тикеров, ${nOpens} записей`);
if (openCut) console.log(`[prices] торги ${openCutDay} ещё не закрыты: бар этого дня не записан у ${openCut} рядов (появится в прогоне после закрытия)`);
if (tailKept.length) console.log(`[prices] ответ кончался раньше кэша у ${tailKept.length} рядов (${tailKept.slice(0, 8).join(', ')}${tailKept.length > 8 ? '…' : ''}): последние бары кэша сохранены (стык с ответом сверен), полный ответ их заместит`);
if (OPENS_ONLY) {
  console.log(`[prices] --opens-only: обработано ${ok}, нет данных ${miss}, бюджет ${budgetOut ? 'ИСЧЕРПАН' : 'ок'}`);
  process.exit(0);
}
state.updated = today;
if (MODE === 'backfill') state.backfillDone = !budgetOut;
writeJson(statePath, state, true);
writeJson(splitsPath, splits);
// Отчёт о гигиене накапливается между прогонами: в режиме daily обновляется лишь часть
// вселенной, и разовая цифра ничего не сказала бы о состоянии кэша целиком.
const qPath = join(DATA, 'prices', '_quality.json');
const prevQ = readJson(qPath, {});
writeJson(qPath, {
  updated: today,
  rejectedMeta: { ...(prevQ.rejectedMeta ?? {}), ...quality.rejectedMeta },
  droppedBarsLastRun: quality.droppedBars,
  dirtySeriesLastRun: quality.dirtySeries,
  exchangesLastRun: quality.exchanges,
  // Эмитенты справочника SEC по биржам: новая площадка (как TXSE в 2026) видна здесь сразу
  issuerExchanges: exchangeCounts(ref),
}, true);
console.log(`[prices] эмитенты справочника по биржам: ${Object.entries(exchangeCounts(ref)).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`[prices] готово: обновлено ${ok}, сохранён кэш ${kept}, нет данных ${miss}, бюджет ${budgetOut ? 'ИСЧЕРПАН (нужен ещё прогон)' : 'ок'}`);
console.log(`[prices] гигиена: отвергнуто как чужой инструмент ${Object.keys(quality.rejectedMeta).length}, снято выбросов ${quality.droppedBars} в ${quality.dirtySeries} рядах`);
