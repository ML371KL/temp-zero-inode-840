// Запасной источник бара D0 (задание 18.12.2026, audit-840-d0-late-2026-12-18). Yahoo временами отдаёт ряд без бара дня подачи у части
// бумаг и отдаёт его только к утру: ночи 13.11, 18.11 (только адресу GitHub), 19.11, 15.12 и 17.12.2026 — от одной до 23 бумаг дня. Такая
// бумага уходит в unpriced, и бот (ibkr-bot-840, merge_lists — пересечение списков сервера и GitHub) её не покупает, даже если более
// поздняя сборка её уже оценила (18.12.2026: план из одной бумаги вместо трёх).
//
// Правило — два слоя. Первый: котировка из меты того же ответа Yahoo (цена, время, объём и минимум основной сессии, изменение к прошлому
// закрытию; parseYahooChart → quote) — если она за D0 и не раньше закрытия сессии, из неё собирается бар D0 (d0BarFromQuote): без запросов
// и без токенов. Второй — для того, что первый не закрыл: бар D0 берётся у Tiingo (дневные цены US — к 17:30 ET, поправки бирж — до
// 20:00 ET, https://www.tiingo.com/documentation/end-of-day). Обе сборки (сервер и GitHub) делают это одним кодом — иначе бумага была бы
// только в одном списке, и бот увидел бы расхождение. Тариф владельца с 12.2026 — бесплатный: 50 запросов в час и 1 000 в сутки на токен,
// общий для обеих сборок и шага делистнутых. Поэтому спрашиваются только бумаги, которые могут попасть в список: оборот за 20 баров по
// D−1 не ниже D0FILL.minDv1 и закрытие D−1 не ниже D0FILL.minPx1 (порог списка — $10 млн и $5), самые ликвидные первыми, не больше
// D0FILL.maxSymbols за вызов (17.12.2026: 23 бумаги без бара → 10 запросов на сборку). Шаг Tiingo не задерживает отправку списка: таймаут
// запроса D0FILL.timeoutMs, общий срок вызова D0FILL.budgetMs; ответ 429 (лимит), 401/403 (токен не принят), D0FILL.netFailOff сбоев сети
// подряд или исчерпанный срок выключают Tiingo (поле off ответа; сервер после этого не спрашивает его до конца ночи) — ревью 1, находка 1.
// Бар дописывается в свою копию данных, только если:
//  - источник дал строку ровно за D0 с ценой > 0 и объёмом > 0, а сплита в D0 нет (splitFactor Tiingo = 1, у Yahoo — нет события в ответе);
//  - в кэше бара D0 нет, последний бар кэша — предыдущий торговый день, и закрытие источника за этот день совпадает с кэшем в пределах
//    D0FILL.prevTol (та же бумага и та же шкала цены — иначе чужой инструмент или несведённый сплит; у котировки Yahoo прошлое
//    закрытие — цена / (1 + изменение к нему), regularMarketChangePercent);
//  - цена D0 отличается от закрытия накануне не больше чем на D0FILL.maxJump (иначе бумага остаётся «без цены», как раньше).
// Минимум дня D0 (слой lows, гейт «скидка к рынку») пишется из того же источника — у бумаг со сделкой в день D0 (applyD0Lows): иначе гейт
// без минимума считал бы такую покупку «ниже диапазона», а утренний прогон GitHub с минимумом Yahoo — нет (ревью 1, находка 3). Открытия
// не пишутся. Следующий полный прогон GitHub заменит бар рядом Yahoo (кэш замещается целиком). Цену плана бот и так сверяет с закрытием у
// брокера (price_sanity_pct, 5%).
//
// Бенчмарки SPY и IWM (задание 22.12.2026, audit-840-bench-2026-12-22). День D0 обе сборки берут по последнему бару SPY, а 22.12.2026 Yahoo не
// отдал бар дня почти никому, и самому SPY тоже: D0 обеих сборок стал 21.12, бар за него был у всех, запасной шаг не включился, и оба списка
// вышли по ценам прошлого дня. Поэтому бенчмаркам без бара за день подачи (benchLack) обе сборки берут запасной бар тем же шагом до
// определения D0. Открытия не пишутся и здесь: пара «открытие — закрытие» обязана прийти из одного ряда (lib/opens.mjs), и результатов
// вчерашних сделок к IWM и SPY в такую ночь нет, пока Yahoo не отдаст настоящий ряд, — как и без запасного бара.
//
// Справочник контура B (scripts/vps/intraday-ref.mjs) берёт бар последнего закрытого дня тем же первым слоем; Tiingo он не спрашивает.
// Оба слоя закрывают один день; несколько пропущенных дней подряд и дыры внутри ряда — lib/massive.mjs, после них.
import { readPriceCache, writePriceCache, turnover20 } from './prices.mjs';
import { applyLows } from './bars.mjs';
import { nyWall } from './nytime.mjs';
import { marketCloseEt, isMarketClosed } from './calendar.mjs';
import { OPENS_BENCH } from './opens.mjs';

export const D0FILL = {
  base: 'https://api.tiingo.com',
  maxJump: 0.4,          // |цена D0 / закрытие D−1 − 1| не больше — иначе сплит, чужой инструмент или порча
  prevTol: 0.02,         // закрытие D−1 у источника и в кэше — в пределах 2%
  pauseMs: 300,          // между запросами к Tiingo
  timeoutMs: 9000,       // запрос к Tiingo (ревью 1: 8–10 с)
  budgetMs: 75000,       // весь вызов Tiingo (ревью 1: 60–90 с) — список сервера уходит к 22:20 ET, к вечернему плану бота
  netFailOff: 3,         // столько сбоев сети или 5xx подряд — Tiingo выключен
  nightFailOff: 10,      // столько сбоев запроса за ночь у сервера — Tiingo выключен: попытки каждые 2 минуты иначе выбрали бы лимит обеих сборок
  maxSymbols: 20,        // за один вызов (бесплатный тариф: 50 запросов в час на обе сборки)
  minDv1: 5e6,           // оборот 20 баров по D−1 — бумага с меньшим в список ($10 млн) не попадёт и с баром D0
  minPx1: 4,             // закрытие D−1 — ниже порога цены списка ($5) с запасом на рост дня
  volTol: 0.05,          // сверка котировки с баром в обычную ночь: объём — в пределах 5%
};

// Бенчмарки без бара за день подачи day; биржа в этот день не торговала (Страстная пятница) — бара и не должно быть, список пуст
export const benchLack = (dataDir, day) => (isMarketClosed(day) ? [] : OPENS_BENCH.filter(b => !(readPriceCache(dataDir, b) ?? []).some(x => x[0] === day)));

// Могла ли бумага без бара D0 войти в список: цена и оборот по последнему бару копии — от порогов запасного бара; ряда нет — могла
export const couldList = (dataDir, sym, p = D0FILL) => { const s = readPriceCache(dataDir, sym), i = (s?.length ?? 0) - 1; return i < 0 || (s[i][1] >= p.minPx1 && turnover20(s, i) >= p.minDv1); };

// Тикер панели -> символ Tiingo: класс акций через дефис (BRK.B -> BRK-B), как и у Yahoo
export const tiingoSymbol = t => String(t).trim().toUpperCase().replace(/\./g, '-');

const rnd4 = v => Math.round(v * 10000) / 10000;
// Общие сверки бара D0 любого источника с кэшем: последний бар кэша — prevDay, закрытие накануне у источника (если известно) = кэш ±prevTol,
// скачок цены D0 к нему ≤ maxJump. -> текст отказа или null
function checkAgainstCache(price, prevClose, d0, cached, prevDay, p) {
  const last = cached?.length ? cached[cached.length - 1] : null;
  if (!last) return 'в кэше нет ряда — сверить не с чем';
  if (last[0] >= d0) return 'бар D0 в кэше уже есть';
  if (last[0] !== prevDay) return `последний бар кэша ${last[0]}, а не ${prevDay}`;
  if (prevClose !== null && Math.abs(prevClose / last[1] - 1) > p.prevTol) return `закрытие ${prevDay}: у источника ${rnd4(prevClose)}, в кэше ${last[1]} — другая бумага или шкала`;
  if (Math.abs(price / last[1] - 1) > p.maxJump) return `скачок ${((price / last[1] - 1) * 100).toFixed(0)}% к ${prevDay}`;
  return null;
}

// Котировка из меты ответа Yahoo -> бар D0 [d0, цена, цена, объём] и минимум дня { bar, low } или { why }. Берётся, только если котировка
// за D0 и не раньше закрытия основной сессии этого дня (13:00 в сокращённый день): котировка в торги — недозакрытая цена, котировка за
// D−1 — устаревшая. Дальше — сверки с кэшем (checkAgainstCache); прошлое закрытие котировки — из изменения к нему, если оно есть.
export function d0BarFromQuote(quote, d0, cached, prevDay, splits = [], p = D0FILL) {
  if (!quote) return { why: 'в ответе нет котировки' };
  const wall = nyWall(quote.time * 1000), day = wall.slice(0, 10), hm = wall.slice(11, 16), close = marketCloseEt(d0);
  if (day !== d0) return { why: `котировка за ${day}` };
  if (!close || hm < close) return { why: `котировка ${hm} ET — до закрытия сессии` };
  if (!(quote.price > 0)) return { why: 'в котировке нет цены' };
  if (!(quote.volume > 0)) return { why: 'в котировке нет объёма' };
  if ((splits ?? []).some(x => x[0] === d0)) return { why: 'сплит в день D0' };
  const why = checkAgainstCache(quote.price, quote.prevClose ?? null, d0, cached, prevDay, p);
  if (why) return { why };
  return { bar: [d0, rnd4(quote.price), rnd4(quote.price), Math.round(quote.volume)], low: quote.low > 0 ? quote.low : null };
}

// Первый слой для бумаг syms без бара D0: got — ответы Yahoo того же прохода (Map тикер -> parseYahooChart; у сборки GitHub — { quote,
// splits, lows }). Бар дописывается в кэш копии данных. -> { filled, closes, lows: { тикер: [минимум D0, минимум D−1] }, rejected }
export function fillD0FromQuotes(dataDir, got, syms, d0, prevDay, p = D0FILL) {
  const out = { filled: [], closes: {}, lows: {}, rejected: {} };
  if (!d0 || !prevDay) return out;
  for (const sym of new Set(syms ?? [])) {
    const res = got?.get(sym);
    const cached = readPriceCache(dataDir, sym);
    let v;
    // невозможная котировка (время 1e300) роняет расчёт дня — она лишает бара только свою бумагу, а не всех (ревью #44, п. 3)
    try { v = d0BarFromQuote(res?.quote, d0, cached, prevDay, res?.splits, p); } catch (e) { v = { why: `котировка не читается (${e.message})` }; }
    if (!v.bar) { out.rejected[sym] = v.why; continue; }
    writePriceCache(dataDir, sym, [...cached, v.bar]);
    out.filled.push(sym);
    out.closes[sym] = v.bar[1];
    if (v.low) out.lows[sym] = [v.low, res?.lows?.find(x => x[0] === prevDay)?.[1] ?? null];
  }
  return out;
}

// Сверка первого слоя в обычную ночь: у бумаг, чей ответ Yahoo принёс и бар D0, и котировку за D0 после закрытия, — совпадают ли цена
// (в пределах tol) и объём (в пределах p.volTol) котировки с баром. -> { total, off: [[тикер, цена котировки, закрытие бара]],
// offVol: [[тикер, объём котировки, объём бара]] }
export function quoteVsBar(got, d0, tol = 0.005, p = D0FILL) {
  const out = { total: 0, off: [], offVol: [] };
  const close = d0 ? marketCloseEt(d0) : null;
  for (const [sym, res] of got ?? []) {
    const bar = res?.series?.find(x => x[0] === d0), q = res?.quote;
    if (!bar || !q || !close) continue;
    let wall;
    try { wall = nyWall(q.time * 1000); } catch { continue; }      // невозможное время: сверка — справочная, сборку не роняет
    if (wall.slice(0, 10) !== d0 || wall.slice(11, 16) < close) continue;
    out.total++;
    if (Math.abs(q.price / bar[1] - 1) > tol) out.off.push([sym, q.price, bar[1]]);
    if (q.volume > 0 && bar[3] > 0 && Math.abs(q.volume / bar[3] - 1) > p.volTol) out.offVol.push([sym, q.volume, bar[3]]);
  }
  return out;
}

// Строка журнала по первому слою (или null, если спрашивать было некого)
export function quoteFillNote(r, asked) {
  if (!asked) return null;
  const rej = Object.entries(r.rejected);
  return `бар D0 из котировки Yahoo (ряд без него у ${asked} бумаг): взят у ${r.filled.length}`
    + (r.filled.length ? ` (${r.filled.slice(0, 8).map(t => `${t} ${r.closes[t]}`).join(', ')}${r.filled.length > 8 ? '…' : ''})` : '')
    + (rej.length ? `; не взят у ${rej.length} (${rej.slice(0, 4).map(([t, w]) => `${t}: ${w}`).join('; ')}${rej.length > 4 ? '…' : ''})` : '');
}

// Строки Tiingo за [prevDay, d0] -> { bar: [d0, close, close, volume], low: [минимум D0, минимум D−1] } или { why } — почему не взят.
// cached — ряд кэша (readPriceCache), prevDay — предыдущий торговый день (последний бар кэша должен быть им).
export function d0BarFromTiingo(rows, d0, cached, prevDay, p = D0FILL) {
  if (!Array.isArray(rows) || !rows.length) return { why: 'Tiingo: пустой ответ' };
  const at = iso => rows.find(r => String(r?.date ?? '').slice(0, 10) === iso);
  const r0 = at(d0);
  if (!r0) return { why: `Tiingo: нет строки за ${d0}` };
  const close = Number(r0.close), vol = Number(r0.volume), sf = r0.splitFactor === undefined ? 1 : Number(r0.splitFactor);
  if (!(close > 0)) return { why: 'Tiingo: нет закрытия' };
  if (!(vol > 0)) return { why: 'Tiingo: объём 0 (замороженная котировка)' };
  if (sf !== 1) return { why: `Tiingo: сплит ${sf} в день D0` };
  const last = cached?.length ? cached[cached.length - 1] : null;
  if (last && last[0] === prevDay) {
    const pc = Number(at(prevDay)?.close);
    if (!(pc > 0)) return { why: `Tiingo: нет строки за ${prevDay} — сверить не с чем` };
    const why = checkAgainstCache(close, pc, d0, cached, prevDay, p);
    if (why) return { why: why.replace('у источника', 'Tiingo') };
  } else {
    const why = checkAgainstCache(close, null, d0, cached, prevDay, p);
    if (why) return { why };
  }
  const lo = Number(r0.low), plo = Number(at(prevDay)?.low);
  return { bar: [d0, rnd4(close), rnd4(close), Math.round(vol)], low: lo > 0 ? [lo, plo > 0 ? plo : null] : null };
}

// Кого из бумаг без бара D0 спрашивать: последний бар кэша — prevDay (иначе ответ сверить не с чем), оборот 20 баров по D−1 и закрытие D−1 —
// не ниже порогов. -> { ask: [тикеры по убыванию оборота], skip: { тикер: почему } }; бумага с баром D0 в кэше не попадает никуда.
export function d0Candidates(dataDir, syms, d0, prevDay, p = D0FILL) {
  const ask = [], skip = {};
  for (const sym of new Set(syms ?? [])) {
    const cached = readPriceCache(dataDir, sym);
    const last = cached?.length ? cached[cached.length - 1] : null;
    if (last && last[0] >= d0) continue;                                            // бар уже есть (пришёл от Yahoo) — не трогаем
    if (!last || last[0] !== prevDay) { skip[sym] = last ? `последний бар кэша ${last[0]}, а не ${prevDay}` : 'в кэше нет ряда — сверить не с чем'; continue; }
    const dv1 = turnover20(cached, cached.length - 1);
    if (!(last[1] >= p.minPx1)) { skip[sym] = `закрытие ${prevDay} ${last[1]} — ниже $${p.minPx1}`; continue; }
    if (!(dv1 >= p.minDv1)) { skip[sym] = `оборот до ${prevDay} $${((dv1 ?? 0) / 1e6).toFixed(1)} млн — ниже $${p.minDv1 / 1e6} млн`; continue; }
    ask.push([sym, dv1]);
  }
  ask.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return { ask: ask.map(x => x[0]), skip };
}

// Бумаги syms без бара D0 -> отбор (d0Candidates), запрос к Tiingo по каждой (окно prevDay..d0), проверка и дописывание бара в кэш копии данных.
// -> { filled: [тикеры], closes: { тикер: закрытие D0 }, lows: { тикер: [минимум D0, минимум D−1] }, rejected: { тикер: почему },
// failed: { тикер: сбой запроса }, skipped: { тикер: почему не спрашивали — окончательно на эту ночь }, deferred: [тикеры сверх maxSymbols —
// можно спросить в следующем вызове], off: null | причина, по которой Tiingo выключен (429, 401/403, сбои сети подряд, срок вызова) }.
// Без токена — ничего не делает. nowFn — часы срока вызова (самотесты).
export async function fillD0FromTiingo(dataDir, syms, d0, prevDay, { token, base = D0FILL.base, fetchImpl = fetch, pauseMs = D0FILL.pauseMs,
  sleep = ms => new Promise(r => setTimeout(r, ms)), nowFn = Date.now, p = D0FILL } = {}) {
  const out = { filled: [], closes: {}, lows: {}, rejected: {}, failed: {}, skipped: {}, deferred: [], off: null };
  if (!token || !d0 || !prevDay || !syms?.length) return out;
  const { ask, skip } = d0Candidates(dataDir, syms, d0, prevDay, p);
  out.skipped = skip;
  const list = ask.slice(0, p.maxSymbols);
  out.deferred = ask.slice(p.maxSymbols);
  const started = nowFn();
  let netFails = 0;
  const stop = (i, why) => {
    out.off = why;
    for (const rest of list.slice(i)) if (!out.failed[rest]) out.failed[rest] = 'не спрошено — Tiingo выключен';
  };
  for (let i = 0; i < list.length; i++) {
    const sym = list[i];
    if (i) await sleep(pauseMs);
    if (nowFn() - started >= p.budgetMs) { stop(i, `срок вызова ${Math.round(p.budgetMs / 1000)} с исчерпан`); break; }
    const cached = readPriceCache(dataDir, sym);
    let rows;
    try {
      // токен — заголовком, а не в адресе: адрес попадает в тексты сетевых ошибок (как в scripts/tiingo.mjs)
      const url = `${base}/tiingo/daily/${encodeURIComponent(tiingoSymbol(sym))}/prices?startDate=${prevDay}&endDate=${d0}&format=json`;
      const r = await fetchImpl(url, { headers: { 'Content-Type': 'application/json', Authorization: `Token ${token}` }, signal: AbortSignal.timeout(p.timeoutMs) });
      // лимит тарифа и неверный токен: остальные не спрашиваем — каждый запрос сверх лимита только продлевает отказ
      if (r.status === 429) { out.failed[sym] = 'Tiingo: лимит (HTTP 429)'; stop(i, 'лимит тарифа (HTTP 429)'); break; }
      if (r.status === 401 || r.status === 403) { out.failed[sym] = `Tiingo: HTTP ${r.status}`; stop(i, `токен не принят (HTTP ${r.status})`); break; }
      if (r.status === 404 || r.status === 400) { netFails = 0; out.rejected[sym] = `Tiingo: HTTP ${r.status}`; continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      rows = await r.json();
      netFails = 0;
    } catch (e) {
      out.failed[sym] = `Tiingo: ${e.name === 'TimeoutError' ? `нет ответа за ${p.timeoutMs / 1000} с` : e.message || e}`;
      if (++netFails >= p.netFailOff) { stop(i + 1, `${netFails} сбоя сети подряд`); break; }
      continue;
    }
    const v = d0BarFromTiingo(rows, d0, cached, prevDay, p);
    if (!v.bar) { out.rejected[sym] = v.why; continue; }
    writePriceCache(dataDir, sym, [...cached, v.bar]);
    out.filled.push(sym);
    out.closes[sym] = v.bar[1];
    if (v.low) out.lows[sym] = v.low;
  }
  return out;
}

// Строка журнала по итогу fillD0FromTiingo (или null, если спрашивать было некого); у взятых — закрытие D0 (сверка с официальным)
export function d0FillNote(r, asked) {
  if (!asked) return null;
  const fmt = a => `${a.slice(0, 8).map(t => (r.closes?.[t] ? `${t} ${r.closes[t]}` : t)).join(', ')}${a.length > 8 ? '…' : ''}`;
  const rej = Object.entries(r.rejected), fail = Object.keys(r.failed), skip = Object.keys(r.skipped ?? {}), def = r.deferred ?? [];
  return `бар D0 у Tiingo (Yahoo ответил без него у ${asked} бумаг): взят у ${r.filled.length}${r.filled.length ? ` (${fmt(r.filled)})` : ''}`
    + (rej.length ? `; не взят у ${rej.length} (${rej.slice(0, 4).map(([t, w]) => `${t}: ${w}`).join('; ')}${rej.length > 4 ? '…' : ''})` : '')
    + (fail.length ? `; сбой запроса у ${fail.length} (${fmt(fail)})` : '')
    + (r.off ? `; Tiingo выключен: ${r.off}` : '')
    + (skip.length ? `; не спрашивали ${skip.length} (в список не попадут или сверить не с чем)` : '')
    + (def.length ? `; отложены ${def.length} (сверх лимита вызова)` : '');
}

// Минимум дня D0 из запасного источника — в слой lows (тот же вид, что у applyLows: «тикер, дата, минимум, минимум накануне»), только у
// бумаг need — со сделкой в день D0 (у остальных гейт «скидка к рынку» на D0 не смотрит). lows — { тикер: [минимум D0, минимум D−1|null] }
// из fillD0FromQuotes / fillD0FromTiingo. Номинальная шкала: сплита в D0 нет (проверено при взятии бара); сплит после d0 (день из дыры внутри ряда,
// lib/massive.mjs) учитывают splits — { тикер: [[дата, коэффициент]] } сверх известных копии данных. -> число дописанных строк
export function applyD0Lows(dataDir, d0, prevDay, lows, need, splits = {}) {
  const got = new Map(), needs = {};
  for (const [sym, [lo, plo]] of Object.entries(lows ?? {})) {
    if (!need?.has(sym) || !(lo > 0)) continue;
    got.set(sym, { lows: [...(plo > 0 ? [[prevDay, plo]] : []), [d0, lo]], splits: splits[sym] ?? [] });
    needs[sym] = [d0];
  }
  return got.size ? applyLows(dataDir, got, needs) : 0;
}
