// Запасной источник бара D0 (задание 18.12.2026, audit-840-d0-late-2026-12-18). Yahoo временами отдаёт ряд без бара дня подачи у части
// бумаг и отдаёт его только к утру: ночи 13.11, 18.11 (только адресу GitHub), 19.11, 15.12 и 17.12.2026 — от одной до 23 бумаг дня. Такая
// бумага уходит в unpriced, и бот (ibkr-bot-840, merge_lists — пересечение списков сервера и GitHub) её не покупает, даже если более
// поздняя сборка её уже оценила (18.12.2026: план из одной бумаги вместо трёх).
//
// Правило: бумаге дня, у которой после прохода Yahoo нет бара D0, бар D0 берётся у Tiingo (тариф владельца; дневные цены US — к 17:30 ET,
// поправки бирж — до 20:00 ET, https://www.tiingo.com/documentation/end-of-day). Обе сборки (сервер и GitHub) делают это одним кодом —
// иначе бумага была бы только в одном списке, и бот увидел бы расхождение. Бар дописывается в свою копию данных, только если:
//  - у Tiingo есть строка ровно за D0 с закрытием > 0 и объёмом > 0, а сплита в D0 нет (splitFactor = 1);
//  - в кэше бара D0 нет, а последний бар кэша — предыдущий торговый день, и закрытие Tiingo за этот день совпадает с кэшем в пределах
//    D0FILL.prevTol (та же бумага и та же шкала цены — иначе чужой инструмент или несведённый сплит);
//  - закрытие D0 отличается от закрытия накануне не больше чем на D0FILL.maxJump (иначе бумага остаётся «без цены», как раньше).
// Минимумы дня (слой lows) и открытия отсюда не пишутся: у второй сборки их тоже нет, и гейт «скидка к рынку» у обеих сборок работает
// одинаково. Следующий полный прогон GitHub заменит бар рядом Yahoo (кэш замещается целиком). Цену плана бот и так сверяет с закрытием
// у брокера (price_sanity_pct, 5%).
import { readPriceCache, writePriceCache } from './prices.mjs';

export const D0FILL = {
  base: 'https://api.tiingo.com',
  maxJump: 0.4,          // |закрытие D0 / закрытие D−1 − 1| не больше — иначе сплит, чужой инструмент или порча
  prevTol: 0.02,         // закрытие D−1 у Tiingo и в кэше — в пределах 2%
  pauseMs: 300,          // между запросами к Tiingo
  timeoutMs: 20000,
  maxSymbols: 120,       // за один вызов; бумаг дня без бара D0 бывало до 23
};

// Тикер панели -> символ Tiingo: класс акций через дефис (BRK.B -> BRK-B), как и у Yahoo
export const tiingoSymbol = t => String(t).trim().toUpperCase().replace(/\./g, '-');

// Строки Tiingo за [from, d0] -> бар D0 для кэша [d0, close, close, volume] или { why } — почему не взят.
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
  if (!last) return { why: 'в кэше нет ряда — сверить не с чем' };
  if (last[0] >= d0) return { why: 'бар D0 в кэше уже есть' };
  if (last[0] !== prevDay) return { why: `последний бар кэша ${last[0]}, а не ${prevDay}` };
  const rp = at(prevDay), pc = Number(rp?.close);
  if (!(pc > 0)) return { why: `Tiingo: нет строки за ${prevDay} — сверить не с чем` };
  if (Math.abs(pc / last[1] - 1) > p.prevTol) return { why: `закрытие ${prevDay}: Tiingo ${pc}, кэш ${last[1]} — другая бумага или шкала` };
  if (Math.abs(close / last[1] - 1) > p.maxJump) return { why: `скачок ${((close / last[1] - 1) * 100).toFixed(0)}% к ${prevDay}` };
  const rnd = v => Math.round(v * 10000) / 10000;
  return { bar: [d0, rnd(close), rnd(close), Math.round(vol)] };
}

// Бумаги syms без бара D0 -> запрос к Tiingo по каждой (окно prevDay..d0), проверка и дописывание бара в кэш копии данных.
// -> { filled: [тикеры], closes: { тикер: закрытие D0 }, rejected: { тикер: почему }, failed: { тикер: сбой запроса } }. Без токена — ничего не делает.
export async function fillD0FromTiingo(dataDir, syms, d0, prevDay, { token, base = D0FILL.base, fetchImpl = fetch, pauseMs = D0FILL.pauseMs,
  sleep = ms => new Promise(r => setTimeout(r, ms)), p = D0FILL } = {}) {
  const out = { filled: [], closes: {}, rejected: {}, failed: {} };
  if (!token || !d0 || !prevDay || !syms?.length) return out;
  const list = [...new Set(syms)].slice(0, p.maxSymbols);
  for (let i = 0; i < list.length; i++) {
    const sym = list[i];
    if (i) await sleep(pauseMs);
    const cached = readPriceCache(dataDir, sym);
    const last = cached?.length ? cached[cached.length - 1][0] : null;
    if (last && last >= d0) continue;                                            // бар уже есть (пришёл от Yahoo) — не трогаем
    // без бара накануне в кэше сверить ответ не с чем — и спрашивать незачем (новая бумага без ряда, дыра в ряду)
    if (last !== prevDay) { out.rejected[sym] = last ? `последний бар кэша ${last}, а не ${prevDay}` : 'в кэше нет ряда — сверить не с чем'; continue; }
    let rows;
    try {
      // токен — заголовком, а не в адресе: адрес попадает в тексты сетевых ошибок (как в scripts/tiingo.mjs)
      const url = `${base}/tiingo/daily/${encodeURIComponent(tiingoSymbol(sym))}/prices?startDate=${prevDay}&endDate=${d0}&format=json`;
      const r = await fetchImpl(url, { headers: { 'Content-Type': 'application/json', Authorization: `Token ${token}` }, signal: AbortSignal.timeout(p.timeoutMs) });
      if (r.status === 404 || r.status === 400) { out.rejected[sym] = `Tiingo: HTTP ${r.status}`; continue; }
      if (!r.ok) { out.failed[sym] = `Tiingo: HTTP ${r.status}`; continue; }
      rows = await r.json();
    } catch (e) { out.failed[sym] = `Tiingo: ${e.message || e}`; continue; }
    const v = d0BarFromTiingo(rows, d0, cached, prevDay, p);
    if (!v.bar) { out.rejected[sym] = v.why; continue; }
    writePriceCache(dataDir, sym, [...cached, v.bar]);
    out.filled.push(sym);
    out.closes[sym] = v.bar[1];
  }
  return out;
}

// Строка журнала по итогу fillD0FromTiingo (или null, если спрашивать было некого); у взятых — закрытие D0 (сверка с официальным)
export function d0FillNote(r, asked) {
  if (!asked) return null;
  const fmt = a => `${a.slice(0, 8).map(t => (r.closes?.[t] ? `${t} ${r.closes[t]}` : t)).join(', ')}${a.length > 8 ? '…' : ''}`;
  const rej = Object.entries(r.rejected), fail = Object.keys(r.failed);
  return `бар D0 у Tiingo (Yahoo ответил без него у ${asked} бумаг): взят у ${r.filled.length}${r.filled.length ? ` (${fmt(r.filled)})` : ''}`
    + (rej.length ? `; не взят у ${rej.length} (${rej.slice(0, 4).map(([t, w]) => `${t}: ${w}`).join('; ')}${rej.length > 4 ? '…' : ''})` : '')
    + (fail.length ? `; сбой запроса у ${fail.length} (${fmt(fail)})` : '');
}
