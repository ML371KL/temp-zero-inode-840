// Воркер панели 840: живые цены (/live) и результат бота (/feed). Отдельный от radar840-quotes намеренно: тот отдаёт боту
// утренний список, и любая его перевыкладка — риск для торгов. Этот воркер боту не нужен, его поломка видна только на странице.
//
// Чем /live отличается от прежнего /quotes (разбор 24.12.2026):
//  · открытия хранятся по бумагам, а не по набору запроса, и ПУСТОЙ ответ не запоминается. Прежний держал «открытия ещё нет»
//    пять минут — отдельно в каждом узле Cloudflare, поэтому один браузер показывал «к IWM», а другой нет;
//  · отказ графика по одной бумаге не отменяет остальные и не ставит на паузу цены;
//  · состояние торгов не участвует: запасной путь его не знает, и из-за этого пропадали все живые столбцы сразу.
import { parseSymbols, fromQuote, fromChart, needOpens, sessionDay, nyParts, checkFeed, opensKeys, drawdown } from './quotes.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const MAX_SYMBOLS = 50;          // больше v7 молча обрезает
const MAX_CHARTS = 26;           // на вызов дано 50 подзапросов вместе с кэшем, около 20 уходит на остальное; прочие открытия — следующим опросом
const TTL = 15;                  // цены в кэше узла
const CHART_TTL = 90;            // то же на пути графика: он стоит запроса на каждую бумагу, частый опрос сам держал бы 429
const STALE_TTL = 1800;          // последний удачный ответ на случай молчания источника
const OPENS_TTL = 86400;
const CRUMB_TTL = 2700;
const COOL_QUOTE = 300;          // пауза после 429 — у цен и у графиков своя
const COOL_CHART = 60;
const FEED_KEY = 'feed.json';
const FEED_MAX = 4 * 1024 * 1024;
const ORIGINS = new Set(['https://ml371kl.github.io', 'http://localhost:8843', 'http://localhost:8641']);
const KEY = p => 'https://radar840-panel.internal/' + p;

const cors = origin => ({
  'Access-Control-Allow-Origin': ORIGINS.has(origin) ? origin : 'https://ml371kl.github.io', 'Vary': 'Origin',
  'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Max-Age': '86400',
});
const json = (body, status, origin, extra = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors(origin), ...extra },
});
const put = (cache, key, body, ttl) => cache.put(KEY(key), new Response(JSON.stringify(body), { headers: { 'Cache-Control': `max-age=${ttl}`, 'Content-Type': 'application/json' } }));
const get = async (cache, key) => { const r = await cache.match(KEY(key)); return r ? r.json() : null; };

async function getCrumb(cache, force) {
  if (!force) { const hit = await get(cache, 'crumb'); if (hit) return hit; }
  const c = await fetch('https://fc.yahoo.com/', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const set = typeof c.headers.getSetCookie === 'function' ? c.headers.getSetCookie() : [c.headers.get('set-cookie')].filter(Boolean);
  const cookie = set.map(s => String(s).split(';')[0]).join('; ');
  if (!cookie) throw new Error('нет куки');
  const crumb = (await (await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, 'Cookie': cookie } })).text()).trim();
  if (!crumb || crumb.length > 64 || crumb.includes('<')) throw new Error('нет crumb');
  const pair = { cookie, crumb };
  await put(cache, 'crumb', pair, CRUMB_TTL);
  return pair;
}
async function fetchQuotes(cache, symbols) {
  if (await get(cache, 'cool-quote')) throw new Error('пауза после 429');
  let pair;
  try { pair = await getCrumb(cache, false); } catch (e) { await put(cache, 'cool-quote', 1, COOL_CHART); throw e; }
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('https://query1.finance.yahoo.com/v7/finance/quote?symbols=' + encodeURIComponent(symbols.join(',')) + '&crumb=' + encodeURIComponent(pair.crumb),
      { headers: { 'User-Agent': UA, 'Cookie': pair.cookie, 'Accept': 'application/json' } });
    if (r.status === 401 && attempt === 0) { pair = await getCrumb(cache, true); continue; }
    if (r.status === 429) await put(cache, 'cool-quote', 1, COOL_QUOTE);
    if (!r.ok) throw new Error('v7 HTTP ' + r.status);
    const q = fromQuote((await r.json())?.quoteResponse?.result, symbols);
    if (!Object.keys(q).length) throw new Error('v7 без цен');
    return q;
  }
  throw new Error('v7 отверг crumb');
}
async function fetchCharts(cache, symbols) {
  const out = {};
  if (!symbols.length || await get(cache, 'cool-chart')) return out;
  let limited = false;
  await Promise.all(symbols.slice(0, MAX_CHARTS).map(async s => {
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?interval=5m&range=1d`, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      if (r.status === 429) limited = true;
      if (!r.ok) return;
      const x = fromChart(await r.json());
      if (x) out[s] = x;
    } catch { /* одна бумага без ответа остальным не мешает */ }
  }));
  if (limited) await put(cache, 'cool-chart', 1, COOL_CHART);
  return out;
}

async function handleLive(url, origin, ctx) {
  const symbols = parseSymbols(url.searchParams.get('symbols'), MAX_SYMBOLS);
  if (!symbols.length) return json({ error: 'нужен параметр symbols' }, 400, origin);
  const cache = caches.default, key = 'live/' + symbols.join(',');
  const hit = await get(cache, key);
  if (hit) return json(hit, 200, origin, { 'X-Cache': 'hit' });

  let quotes = {}, src = 'quote', why = null, charts = null;
  try { quotes = await fetchQuotes(cache, symbols); } catch (e) { why = String(e?.message || e); }
  const absent = symbols.filter(s => !quotes[s]);
  if (absent.length) {
    // нет цены из v7 — у всех или у части бумаг: график, который crumb не требует
    charts = await fetchCharts(cache, absent);
    for (const [s, x] of Object.entries(charts)) quotes[s] = { p: x.p, t: x.t };
    if (why) src = 'chart';
  }
  const day = sessionDay(quotes);
  if (!day) {
    const stale = await get(cache, 'stale/' + symbols.join(','));
    return stale ? json({ ...stale, stale: true, why }, 200, origin, { 'X-Cache': 'stale' }) : json({ error: why ?? 'источник молчит' }, 502, origin);
  }
  const [okey, ...older] = opensKeys(day, Date.now() / 1000), opens = (await get(cache, okey)) ?? {};
  const need = needOpens(quotes, opens, day), had = Object.keys(opens).length;
  // предел графиков — один на весь вызов: иначе 8 и больше бумаг без цены v7 выбирают 50 подзапросов бесплатного плана, и память открытий не пишется
  const more = need.filter(s => !charts?.[s]).slice(0, Math.max(0, MAX_CHARTS - absent.length));
  if (more.length) charts = { ...charts, ...await fetchCharts(cache, more) };
  for (const s of need) if (charts?.[s]?.o && charts[s].day === day) opens[s] = charts[s].o;
  // графики молчат — известное открытие не пропадает: берётся из прежней памяти, но в новую не пишется и будет спрошено снова
  const known = { ...opens };
  for (const k of older) if (need.some(s => !known[s])) for (const [s, v] of Object.entries((await get(cache, k)) ?? {})) known[s] ??= v;
  if (Object.keys(opens).length > had) ctx.waitUntil(put(cache, okey, opens, OPENS_TTL));

  const out = {};
  for (const s of symbols) if (quotes[s]) out[s] = { p: quotes[s].p, t: quotes[s].t, o: nyParts(quotes[s].t).day === day ? known[s] ?? null : null };
  const missing = symbols.filter(s => !out[s]);
  const body = { at: Math.floor(Date.now() / 1000), day, src, quotes: out, ...(missing.length ? { missing } : {}), ...(why ? { why } : {}) };
  ctx.waitUntil(Promise.all([put(cache, key, body, src === 'chart' ? CHART_TTL : TTL), put(cache, 'stale/' + symbols.join(','), body, STALE_TTL)]));
  return json(body, 200, origin, { 'X-Cache': 'miss' });
}

// Уровень рынка для блока «Всплеск покупок»: раз в час на узел
async function handleMarket(origin, ctx) {
  const cache = caches.default, hit = await get(cache, 'market2');
  if (hit) return json(hit, 200, origin, { 'X-Cache': 'hit' });
  const r = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=1d&range=2y', { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }).catch(() => null);
  const x = r?.ok ? drawdown(await r.json().catch(() => null)) : null;
  if (!x) return json({ error: 'источник молчит' }, 502, origin);
  ctx.waitUntil(put(cache, 'market2', x, 3600));
  return json(x, 200, origin);
}

function sameToken(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}
// Результат бота читается по паролю страницы (секрет PAGE_PASSWORD), пишется по отдельному длинному токену (FEED_TOKEN): пароль
// владелец выбирает простой, и право записи он давать не должен.
async function handleFeed(request, env, origin) {
  if (!env.STORE) return json({ error: 'хранилище не подключено' }, 503, origin);
  const key = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '')?.[1] ?? '';
  if (request.method === 'GET') {
    if (!env.PAGE_PASSWORD) return json({ error: 'пароль страницы не задан' }, 503, origin);
    // в заголовок проходит только латиница, поэтому пароль сравнивается в виде encodeURIComponent: годится любой
    if (!sameToken(key, encodeURIComponent(env.PAGE_PASSWORD))) return json({ error: 'неверный пароль' }, 401, origin);
    const o = await env.STORE.get(FEED_KEY);
    return o ? json(await o.text(), 200, origin) : json({ error: 'сводки ещё нет' }, 404, origin);
  }
  if (request.method !== 'PUT') return json({ error: 'method' }, 405, origin);
  if (!env.FEED_TOKEN) return json({ error: 'приём не настроен' }, 503, origin);
  if (!sameToken(key, env.FEED_TOKEN)) return json({ error: 'нужен токен' }, 401, origin);
  if (Number(request.headers.get('Content-Length') ?? 0) > FEED_MAX) return json({ error: 'слишком велико' }, 413, origin);
  const text = await request.text(), check = checkFeed(text);
  if (text.length > FEED_MAX) return json({ error: 'слишком велико' }, 413, origin);
  if (!check.ok) return json({ error: check.why }, 400, origin);
  const prev = (await env.STORE.head(FEED_KEY))?.customMetadata;
  if (prev?.built && prev.built > check.built) return json({ error: 'в хранилище сводка новее' }, 409, origin);
  await env.STORE.put(FEED_KEY, text, { httpMetadata: { contentType: 'application/json' }, customMetadata: { built: check.built } });
  return json({ ok: true, built: check.built, days: check.days }, 200, origin);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') ?? '', url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    if (url.pathname === '/feed') return handleFeed(request, env, origin);
    if (request.method !== 'GET') return json({ error: 'method' }, 405, origin);
    if (url.pathname === '/live') return handleLive(url, origin, ctx);
    if (url.pathname === '/market') return handleMarket(origin, ctx);
    if (url.pathname === '/health') return json({ ok: true }, 200, origin);
    return json({ error: 'not found' }, 404, origin);
  },
};
