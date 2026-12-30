// Главный экран. Порядок: сколько заработано → что сейчас → бумаги дня → сделки и сигнал.
//
// Три источника, и ни один не подменяет другой:
//  · деньги — только книга бота (botfeed.js); итог страницы равен итогу счёта;
//  · список дня — morning.json (сборка на сервере и на GitHub, как раньше);
//  · цены «сейчас» — воркер панели; у бумаг бота вход — цена его исполнения, у остальных — подтверждённое открытие.
import { esc, trunc, cls, word, plural, monthRu, fmtNum, fmtSgn, fmtPct, fmtShare, fmtPrice, fmtMoney, fmtUsd, fmtDate, fmtDateLong, fmtDow, fmtDowAcc, nice } from './fmt.js';
import { cleanFeed, cleanFpi, cleanShadow, totals, botDay } from './botfeed.js';
import { surgeState, EPISODES, DEEP, USUAL, after } from './surge.js';
import { nyNow, nyMoment, session, takeAnswer, restoreDay, liveRow, pxNow, iwmChange, feedLate, ySym, closeMin, OPEN_MIN } from './live.js';
import { pickBotSplit } from './botsplit.js';
import { layout, labelBox } from './radar.js';
import { nextMarketDay, isMarketClosed, isSecClosed, mocCutoffEt } from './calendar.js';

const $ = s => document.querySelector(s);
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const PANEL = LOCAL ? 'http://localhost:8787' : 'https://radar840-panel.financehub.workers.dev';   // цены и результат бота
const QUOTES = 'https://radar840-quotes.financehub.workers.dev';                                   // список дня; запас для цен
export const GUIDE = 'https://github.com/ML371KL/temp-zero-inode-840/blob/main/docs/%D0%A7%D0%A2%D0%9E-%D0%A0%D0%90%D0%91%D0%9E%D0%A2%D0%90%D0%95%D0%A2.md';
const PRICE_MS = 20000, PRICE_IDLE_MS = 300000, FEED_MS = 60000, FEED_IDLE_MS = 600000, LIST_MS = 300000, MARKET_MS = 3600000;
const ROLE = { F: 'финдиректор', C: 'гендиректор', O: 'офицер', D: 'директор', T: 'владелец 10%', X: 'прочее' };
const WHY_NOT = {
  k: 'бот берёт до трёх бумаг в день', exch: 'биржа листинга не подходит', small: 'заявка вышла бы меньше минимума', px: 'закрытие не сошлось с брокером',
  ibkr: 'IBKR не принимает заявку по этой бумаге', nofill: 'заявка на открытии не исполнилась', reject: 'биржа или брокер не приняли заявку', score: 'скор ниже порога', other: 'не вошла в план',
};
const SKIPPED = {
  noopen: 'нет цены открытия', noclose: 'нет цены закрытия', nobench: 'нет данных по IWM', frozen: 'котировка застыла', px: 'открытие ниже $5',
  limit: 'открытие выше лимита заявки: +10% к закрытию дня подачи',
};

const S = {
  morning: null, stats: null, statsAt: 0, market: null, marketAt: 0, meta: null, feed: null, feedAt: 0, feedOld: false, split: null,
  mem: null, priceAt: 0, priceErr: null, listAt: 0, day: null, busy: {}, timer: null, locked: false,
};
const now = () => Date.now();

// ---------- единица денег: доллары или доля капитала ----------
const UNIT_KEY = 'ir-unit', PASS_KEY = 'ir-pass', FREE = '-';           // FREE — вход без результата бота
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* частное окно */ } }, del: k => { try { localStorage.removeItem(k); } catch { /* то же */ } } };
const inUsd = () => store.get(UNIT_KEY) !== 'pct' && !!S.feed;
const cash = (v, digits = 2) => (inUsd() ? fmtUsd(v === null || v === undefined ? NaN : v * S.feed.cap) : fmtPct(v, digits));
const cashCls = v => (inUsd() ? cls(v * S.feed.cap, 0) : cls(v * 100, 2));

// ---------- загрузка ----------
async function getJson(url, ms = 12000, headers = undefined) {
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(ms), headers });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
  return res.json();
}
// Один запрос каждого вида в воздухе: медленный ответ не копит очередь
async function once(key, fn) {
  if (S.busy[key]) return S.busy[key];
  S.busy[key] = fn().finally(() => { S.busy[key] = null; });
  return S.busy[key];
}
// Список — страница (GitHub) и воркер (сервер): показывается свежее по дате подачи, при равенстве — по времени сборки
const loadList = () => once('list', async () => {
  const got = (await Promise.allSettled([getJson('data/morning.json'), getJson(QUOTES + '/morning')]))
    .filter(r => r.status === 'fulfilled' && Array.isArray(r.value?.days)).map(r => r.value);
  if (!got.length) { if (!S.morning) throw new Error('список не загрузился'); return; }
  const best = got.sort((a, b) => (b.listFor ?? '').localeCompare(a.listFor ?? '') || (b.builtAt ?? '').localeCompare(a.builtAt ?? ''))[0];
  const newer = !S.morning || (best.listFor ?? '') > (S.morning.listFor ?? '');
  S.morning = best; S.listAt = now();
  dispatchEvent(new CustomEvent('ir-list', { detail: { listFor: best.listFor, source: best.source } }));      // плашке о пропущенных днях (app.js)
  try { S.split = pickBotSplit(got, now()); } catch { S.split = null; }
  // вышел новый список — открытая вкладка сама переходит на него, как если бы её только что открыли
  if (newer) S.day = null;
});
const FEED_KEY = 'ir-feed';
// Результат бота — по паролю. Неверный пароль — окно входа; воркер молчит — последняя сохранённая сводка с пометкой
const loadFeed = () => once('feed', async () => {
  const pass = store.get(PASS_KEY);
  S.feedAt = now();
  if (pass === FREE) { S.feed = null; return; }
  if (!pass) { lock(); return; }
  try {
    const f = cleanFeed(await getJson(PANEL + '/feed', 12000, { Authorization: 'Bearer ' + encodeURIComponent(pass) }));
    if (!f) throw new Error('сводка не сходится');
    S.feed = f; S.feedOld = feedLate(f.built, now());        // воркер отвечает, а читатель книги встал — это тоже старая сводка
    store.set(FEED_KEY, JSON.stringify(f));
  } catch (e) {
    if (e?.status === 401) { store.del(PASS_KEY); store.del(FEED_KEY); S.feed = null; lock('Неверный пароль'); return; }
    console.warn('[бот] сводка недоступна:', e?.message ?? e);
    S.feedOld = true;
    if (!S.feed) { try { S.feed = cleanFeed(JSON.parse(store.get(FEED_KEY))); } catch { S.feed = null; } }
  }
});
function lock(err = '') { S.locked = true; $('#login').hidden = false; $('#gate-err').textContent = err; if (!matchMedia('(pointer: coarse)').matches) $('#pass').focus(); }
function unlock(pass) { store.set(PASS_KEY, pass); $('#gate-err').textContent = ''; loadFeed().then(() => { if (store.get(PASS_KEY)) { S.locked = false; $('#login').hidden = true; $('#pass').value = ''; tick(true); } }); }
$('#gate').addEventListener('submit', e => { e.preventDefault(); const v = $('#pass').value.trim(); if (v) unlock(v); else $('#pass').focus(); });
$('#gate-skip').addEventListener('click', () => unlock(FREE));

// День, по которому сейчас нужны живые цены: торговый день с 09:30 и до полуночи по Нью-Йорку
export function activeDay(ms = now()) {
  const n = nyNow(ms);
  return !isMarketClosed(n.day) && n.min >= OPEN_MIN ? n.day : null;
}
const MEM_KEY = 'ir-opens-5m';      // прежний ключ ir-opens не читается: в нём могли остаться открытия из дневного бара
const loadPrices = () => once('prices', async () => {
  const day = activeDay();
  if (!day) return;
  if (S.mem?.day !== day) { S.mem = restoreDay(store.get(MEM_KEY), day) ?? { day, at: 0, o: {}, q: {} }; S.priceAt = 0; S.priceErr = null; }
  const list = dayRows(day), bot = S.feed?.today?.d === day ? S.feed.today.pos.map(p => p.t) : [];
  const syms = [...new Set(['IWM', ...bot, ...list.map(r => r.t)].map(ySym))].slice(0, 50);
  let got = 0, silent = false;
  // stale — воркер отдал запас: источник молчит, свежими такие цены не считаются
  const take = body => { const r = takeAnswer(S.mem, day, body, now()); S.mem = r.mem; if (r.fresh) got += r.n; else silent = true; return r.fresh; };
  const ask = base => getJson(`${base}symbols=${encodeURIComponent(syms.join(','))}`);
  try {
    try { if (!take(await ask(PANEL + '/live?'))) throw new Error('отдан запас, источник молчит'); }
    catch (e) {
      // запас — прежний воркер: только цены. Открытия он берёт из дневного бара, а там бывает вчерашнее
      console.warn('[цены] воркер панели молчит, беру запасной:', e?.message ?? e);
      take(await ask(QUOTES + '/quotes?'));
    }
    S.priceErr = got ? null : silent ? 'источник не отвечает' : 'сделок этой сессии ещё не видно';
  } catch (e) {
    if (!got) S.priceErr = 'источник не отвечает';
    console.warn('[цены]', e?.message ?? e);
  }
  S.priceAt = S.mem.at;          // время цен — когда ответил источник, а не когда пришёл ответ воркера
  store.set(MEM_KEY, JSON.stringify({ day, o: S.mem.o }));
});

// ---------- дни торгов ----------
const entryOf = d => d.entry ?? nextMarketDay(d.date);
const tradeDays = () => (S.morning?.days ?? []).map(d => ({ ...d, trade: entryOf(d) }));
const listDay = day => tradeDays().find(d => d.trade === day) ?? null;
const dayRows = day => listDay(day)?.rows ?? [];
// Живая цена годится только для дня, которому принадлежит память
const botAt = day => { const m = S.mem?.day === day ? S.mem : null; return botDay(S.feed, day, sym => pxNow(m, sym), iwmChange(m)); };
// День бота со сделкой: хотя бы одна покупка или открытый хедж без покупок
const traded = b => !!b && (b.rows.length > 0 || Math.abs(b.hedge ?? 0) > 1e-9);
// Дни для выбора: из списка (десять последних) и из книги бота (все)
// Идущий день бота, на который списка нет: накануне SEC не работала, а контур B днём купил
const botOnly = () => { const t = S.feed?.today; return t && !listDay(t.d) && (t.pos.length || t.hedge) ? t.d : null; };
const allDays = () => [...new Set([...tradeDays().map(d => d.trade), ...(S.feed?.days ?? []).map(d => d.d), botOnly()].filter(Boolean))].sort().reverse();
const currentDay = () => S.day ?? [tradeDays()[0]?.trade, botOnly(), S.feed?.days.at(-1)?.d].filter(Boolean).sort().at(-1) ?? null;

// ---------- время словами ----------
const hm = ms => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const nyHm = ms => new Date(ms).toLocaleTimeString('ru-RU', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' });
const both = ms => (hm(ms) === nyHm(ms) ? hm(ms) : `${nyHm(ms)} по Нью-Йорку, у вас ${hm(ms)}`);
function span(ms) {
  const m = Math.max(1, Math.round(ms / 60000)), h = Math.floor(m / 60);
  return h >= 24 ? null : h ? `${h} ч${m % 60 ? ` ${m % 60} мин` : ''}` : `${m} мин`;
}

// ---------- что происходит сейчас: словами ----------
const names = rows => rows.map(r => r.t).join(', '), esc0 = s => String(s).replace(/[^A-Z0-9.-]/gi, '');
function headline(ms) {
  const T = activeDay(ms), stop = S.feed?.stopped, left = S.feed?.left?.length ? ` Не продано на закрытии: ${S.feed.left.map(esc0).join(', ')}, бот продаст на следующем открытии.` : '';
  const today = T ? botAt(T) : null, holding = !!today?.live && today.rows.some(r => !r.sold);
  // остановленный бот с открытыми позициями закрывает их сам — тогда главное остаются позиции
  if (stop && !holding) return { state: 'Бот остановлен', tone: 'bad', title: 'Бот не торгует', sub: `Остановлен командой /stop или своим правилом. Возобновляете вы — командой /resume в Telegram.${left}` };
  const hold = (stop ? ' Новых покупок не будет: бот остановлен, возобновить — /resume.' : S.feed?.hold ? ' Перед следующим открытием бот ждёт вашего /ok.' : '') + left;
  if (T) {
    const s = session(T, ms), b = botAt(T), moc = both(s.closeAt);
    const ex = b?.rows.filter(r => r.ex !== null) ?? [];
    const parts = ex.map(r => `${r.t} ${fmtPct(r.ex, 2)}`).join(', ');
    if (s.phase === 'open') {
      const state = `Торги идут, до закрытия ${span(s.closeAt - ms)}`;
      if (!S.feed && store.get(PASS_KEY) === FREE) return { state, title: 'Покупки бота — по паролю', sub: 'Список и цены ниже обновляются.' };
      if (!b || b.phase === 'wait') return { state, title: 'Ждём покупок бота', sub: S.feedOld || !S.feed ? 'Данные бота сейчас недоступны, список и цены ниже обновляются.' : 'Бумаги появятся через минуту-две после открытия.' };
      if (!b.rows.length) return { state, title: 'Сегодня бот без позиций', sub: 'По утреннему списку покупок не было.' + hold };
      return { state, title: b.rows.length === 1 ? `Бот держит ${b.rows[0].t}` : `Бот держит ${plural(b.rows.length, 'бумагу', 'бумаги', 'бумаг')}`,
        sub: `${parts ? `К IWM: ${parts}. ` : ''}Продаст на закрытии, в ${moc}.${stop ? hold : ''}` };
    }
    // после закрытия, пока не вышел следующий список, главное — итог дня
    const next = tradeDays()[0]?.trade;
    if (!next || next <= T) {
      const nd = nextMarketDay(T), tail = ` Следующие торги ${fmtDowAcc(nd)}, ${fmtDateLong(nd)}.`;
      if (b?.rows.length) return { state: 'Торги закрыты', title: b.r === null ? 'День закрыт, итог считается' : `День закрыт: ${cash(b.r)}`, sub: `${parts ? `К IWM: ${parts}.` : ''}${tail}${hold}` };
      return { state: 'Торги закрыты', title: b ? 'День без позиций' : 'День закрыт', sub: tail.trim() + hold };
    }
  }
  if (!S.morning) return { state: 'Списка нет', title: 'Данные ещё не собраны', sub: '' };
  // ближайшее открытие — по часам биржи, а не по списку: в выходные последний список уже отторгован
  const n = nyNow(ms), up = !isMarketClosed(n.day) && n.min < OPEN_MIN ? n.day : nextMarketDay(n.day);
  const d = listDay(up), s = session(up, ms), main = d?.rows.filter(r => r.main) ?? [], wait = span(s.openAt - ms);
  const when = n.day === up ? 'сегодня' : `${fmtDowAcc(up)}, ${fmtDateLong(up)}`;
  const state = wait ? `До открытия ${wait}` : `Торги ${when}`;
  const at = `Открытие ${when}, в ${both(s.openAt)}.`;
  if (!d) return { state, title: `Бумаг к ${fmtDateLong(up)} пока нет`, sub: `Список выходит вечером, после 22:10 по Нью-Йорку, если были новые формы. ${at}${hold}` };
  if (!main.length) return { state, title: 'Покупать нечего', sub: `В списке нет бумаг со скором от 2. ${at}${hold}` };
  return { state, title: main.length <= 3 ? `К покупке: ${names(main)}` : `К покупке ${plural(main.length, 'бумага', 'бумаги', 'бумаг')}`,
    sub: `${main.length > 3 ? 'Бот возьмёт до трёх лучших. ' : ''}${at}${hold}` };
}


// ---------- мелкие части ----------
const dots = n => `<span class="dots" title="Скор ${n} из 4" aria-label="Скор ${n} из 4">${[1, 2, 3, 4].map(i => `<i class="${i <= n ? 'on' : ''}"></i>`).join('')}</span>`;
const ticks4 = (lo, hi) => { const raw = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(m => m >= raw), out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.abs(v) < step / 1e6 ? 0 : v); return [out, step]; };
const wide = el => Math.round(el.clientWidth);
const side = (v, k, half = 50) => { const w = Math.min(half, (Math.abs(v) / k) * half); return `${v >= 0 ? `left:${half}%` : `left:${(half - w).toFixed(1)}%`};width:${w.toFixed(1)}%`; };
const liveToday = ms => { const T = activeDay(ms); if (!T || S.feed?.days.some(d => d.d === T)) return null; const b = botAt(T); return b?.r != null && traded(b) ? b : null; };

// ---------- лента чисел ----------
function renderTape() {
  const t = S.feed ? totals(S.feed) : null, chk = S.split?.check, live = liveToday(now()), last = S.feed?.days.at(-1), el = $('#tape');
  const cell = (a, v, s = '', c = '') => `<div class="q"><span>${a}</span><strong class="${c}">${v}</strong><small>${s}</small></div>`;
  const sg = S.stats?.breadth ? surgeState(S.stats.breadth) : null, surge = sg && sg.kind !== 'none' ? `<a class="q hot" href="#p-surge" data-surge><span>Покупки инсайдеров</span><strong>${sg.kind === 'after' ? 'был всплеск' : sg.weak ? 'слабый всплеск' : 'всплеск'}</strong><small>${monthRu(sg.m)}</small></a>` : '';
  if (!t) { el.innerHTML = chk?.n ? cell('Сделок бота', fmtNum(chk.n), `с ${fmtDate(chk.since)}`) + cell('К IWM на сделку', fmtPct(chk.net, 2), 'после издержек', cls(chk.net * 100, 2)) + surge : surge; el.hidden = !el.innerHTML; return; }
  el.hidden = false;
  el.innerHTML = (live ? cell('Сегодня', cash(live.r), `${plural(live.rows.length, 'бумага', 'бумаги', 'бумаг')}`, cashCls(live.r)) : cell('Последний день', cash(last.r), fmtDate(last.d), cashCls(last.r)))
    + cell('Дней в плюсе', `${t.upDays}<em>/${t.days}</em>`, `с ${fmtDate(t.since)}`) + cell('Сделок', fmtNum(t.n), t.nB ? `${t.nB} в контуре B` : '')
    + cell('Обогнали IWM', `${Math.round((t.edge.win ?? 0) * t.edge.n)}<em>/${t.edge.n}</em>`, fmtShare(t.edge.win)) + cell('Просадка', cash(t.dd), t.ddAt ? fmtDate(t.ddAt) : 'не было') + cell('Комиссии', cash(-t.com), 'уже вычтены') + surge;
}

// ---------- 01: деньги ----------
let curve = [];
function chart(t, w, live, room = 0) {
  const c = live ? [...t.curve, { d: live.d, r: live.r, cum: t.r + live.r, k: 1 }] : t.curve, n = c.length;
  if (n < 2) return '';
  const small = w < 560, H = small ? 260 : Math.max(372, Math.min(540, room)), L = 2, R = small ? 54 : 66, T = 26, S2 = 58, B = 22, iw = w - L - R, ih = H - T - B - S2 - 14, k = inUsd() ? S.feed.cap : 100, P = v => v.toFixed(1);
  let lo = Math.min(0, ...c.map(p => p.cum)), hi = Math.max(0, ...c.map(p => p.cum)); const pad = (hi - lo) * 0.08 || 0.001; lo -= pad; hi += pad;
  const X = i => L + 6 + (i / (n - 1)) * (iw - 12), Y = v => T + (1 - (v - lo) / (hi - lo)) * ih, [tk, step] = ticks4(lo * k, hi * k), yb = H - B - S2 / 2, rm = Math.max(...c.map(p => Math.abs(p.r)), 1e-9);
  const lab = v => (v === 0 ? '0' : inUsd() ? (Math.abs(v) >= 1000 ? `$${fmtNum(v / 1000, v % 1000 ? 1 : 0)}к` : `$${fmtNum(v)}`) : `${fmtSgn(v, Number.isInteger(step) ? 0 : 1)}%`);
  const pts = c.map((p, i) => `${P(X(i))},${P(Y(p.cum))}`).join(' '), mi = c.findIndex(p => p.d === t.fullFrom), xm = mi > 0 ? (X(mi) + X(mi - 1)) / 2 : 0, last = c[n - 1], bw = Math.max(3, Math.min(12, (iw / n) * 0.42));
  return `<svg viewBox="0 0 ${w} ${H}" width="${w}" height="${H}" role="img" aria-label="Накопленный результат бота по дням, сейчас ${cash(last.cum)}">
    <defs><linearGradient id="ar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="ar1"/><stop offset="1" class="ar2"/></linearGradient></defs>
    ${tk.map(v => `<line x1="${L}" x2="${w - R}" y1="${P(Y(v / k))}" y2="${P(Y(v / k))}" class="${v === 0 ? 'g0' : 'g'}"/><text x="${w - R + 12}" y="${P(Y(v / k) + 4)}" class="ax">${lab(v)}</text>`).join('')}
    ${mi > 0 ? `<line x1="${P(xm)}" x2="${P(xm)}" y1="${T - 14}" y2="${H - B}" class="gm"/><text x="${P(xm - 10)}" y="${T - 6}" class="ax" text-anchor="end">${fmtShare(t.smallK)} капитала</text>${small ? '' : `<text x="${P(xm + 10)}" y="${T - 6}" class="ax">весь капитал</text>`}` : ''}
    <polygon points="${P(X(0))},${P(Y(0))} ${pts} ${P(X(n - 1))},${P(Y(0))}" fill="url(#ar)"/><polyline points="${pts}" class="ln" pathLength="1"/>
    <line x1="${L}" x2="${w - R}" y1="${P(yb)}" y2="${P(yb)}" class="g"/>${c.map((p, i) => { const h = Math.max(1.5, (Math.abs(p.r) / rm) * (S2 / 2)); return `<rect x="${P(X(i) - bw / 2)}" width="${P(bw)}" y="${P(p.r >= 0 ? yb - h : yb)}" height="${P(h)}" class="${p.r >= 0 ? 'bu' : 'bd'}"/>`; }).join('')}
    <text x="${w - R + 12}" y="${P(yb + 4)}" class="ax">за день</text><circle cx="${P(X(n - 1))}" cy="${P(Y(last.cum))}" r="10" class="halo"/><circle cx="${P(X(n - 1))}" cy="${P(Y(last.cum))}" r="3.6" class="end"/>
    <text x="${P(X(0) - 6)}" y="${H - 5}" class="ax">${fmtDate(c[0].d)}</text><text x="${P(X(n - 1) + 6)}" y="${H - 5}" class="ax" text-anchor="end">${fmtDate(last.d)}</text>
    <g id="cur" visibility="hidden"><line y1="${T}" y2="${H - B}" class="gm"/><circle r="4" class="end"/></g>
    <rect x="${L}" y="0" width="${iw}" height="${H}" fill="transparent" id="hit" data-g='${JSON.stringify({ L: L + 6, iw: iw - 12, T, ih, lo, hi })}'/></svg><div class="tip" hidden></div>`;
}
function renderMoney() {
  const ms = now(), t = S.feed ? totals(S.feed) : null, chk = S.split?.check, live = liveToday(ms), el = $('#chart');
  $('#unit').hidden = !t; $('#p-money').classList.toggle('bare', !t);
  if (!t) {
    // без пароля или без сводки: деньги не показываются, есть только перевес сделки из прежней открытой сводки
    $('#m-num').textContent = chk?.n ? fmtPct(chk.net, 2) : '—';
    $('#m-sub').innerHTML = `перевес сделки бота к IWM после издержек${store.get(PASS_KEY) === FREE ? ' <button type="button" class="btn" data-login>Ввести пароль</button>' : '. Деньги счёта сейчас недоступны'}`;
    el.innerHTML = ''; return;
  }
  const total = t.r + (live?.r ?? 0), usd = inUsd();
  for (const b of $('#unit').children) b.setAttribute('aria-pressed', String((b.dataset.u === 'usd') === usd));
  $('#m-num').innerHTML = cash(total).replace(/^([+−]?)(\$?)/, '<i>$1$2</i>');
  $('#m-sub').innerHTML = `заработал бот с ${fmtDateLong(t.since)}. ${usd ? `Это ${fmtPct(total, 2)} к капиталу ${fmtMoney(S.feed.cap)}` : `Капитал ${fmtMoney(S.feed.cap)}`}${S.feedOld ? `${fmtMoney(S.feed.cap).endsWith('.') ? '' : '.'} <span class="warn">Сводка от ${new Date(S.feed.built).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}, новой нет</span>` : ''}`;
  curve = live ? [...S.feed.days, { d: live.d, r: live.r, hedge: live.hedge, tr: live.rows.map(r => ({ t: r.t, net: r.val })) }] : S.feed.days;
  el.innerHTML = '';                              // место под график — вся высота ряда: соседняя панель растёт с числом бумаг
  el.innerHTML = chart(t, Math.max(280, wide(el)), live, el.clientHeight);
}
document.addEventListener('click', e => { if (e.target.closest('[data-surge]')) { e.preventDefault(); $('#p-surge').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); } });
document.addEventListener('click', e => { if (e.target.closest('[data-login]')) { store.del(PASS_KEY); lock(); } });
$('#unit').addEventListener('click', e => { const u = e.target.closest('button')?.dataset.u; if (u) { store.set(UNIT_KEY, u); render(); } });
$('#chart').addEventListener('pointermove', e => {
  const hit = $('#hit'), tip = $('#chart .tip'), n = curve.length;
  if (!hit || n < 2) return;
  const g = JSON.parse(hit.dataset.g), r = hit.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left - 6) / (r.width - 12)) * (n - 1)))), d = curve[i];
  const x = g.L + (i / (n - 1)) * g.iw, cum = curve.slice(0, i + 1).reduce((a, q) => a + q.r, 0), y = g.T + (1 - (cum - g.lo) / (g.hi - g.lo)) * g.ih, cur = $('#cur');
  cur.firstElementChild.setAttribute('x1', x); cur.firstElementChild.setAttribute('x2', x); cur.lastElementChild.setAttribute('cx', x); cur.lastElementChild.setAttribute('cy', y); cur.setAttribute('visibility', 'visible');
  tip.innerHTML = `<small>${fmtDateLong(d.d)}</small><b>${cash(cum)}</b><span>за день ${cash(d.r)}</span>${d.tr.map(q => `<span>${esc(q.t)} ${cash(q.net)}</span>`).join('')}${d.hedge ? `<span>хедж ${cash(d.hedge)}</span>` : ''}`;
  tip.hidden = false; tip.style.left = (x + 16 + tip.offsetWidth > $('#chart').clientWidth ? x - 16 - tip.offsetWidth : x + 16) + 'px';
});
$('#chart').addEventListener('pointerleave', () => { const t = $('#chart .tip'); if (t) t.hidden = true; $('#cur')?.setAttribute('visibility', 'hidden'); });

// ---------- 02: сейчас ----------
// Расписание дня: время Нью-Йорка и своё. Новый список выходит, только если SEC в этот день принимала формы
function schedule(day, ms) {
  const c = closeMin(day), steps = [[OPEN_MIN, 'Покупка'], [c, 'Продажа'], [c + 10, 'Итог'], ...(isSecClosed(day) ? [] : [[1330, 'Список']])].map(([m, t]) => [nyMoment(day, m), t]);
  const cur = steps.findIndex(x => x[0] > ms), own = steps.some(x => hm(x[0]) !== nyHm(x[0]));
  return `<ol class="plan" style="--n:${steps.length}">${steps.map(([at, t], i) => `<li class="${at <= ms ? 'ok' : i === cur ? 'cur' : ''}"><b>${t}</b><span>${nyHm(at)}</span>${own ? `<small>у вас ${hm(at)}</small>` : ''}</li>`).join('')}</ol>`;
}
// Настоящий радар: точки — бумаги дня. До открытия ближе к центру — выше скор; в торги яркое кольцо — это IWM, снаружи — кто его обгоняет
function radar(day, size) {
  const d = listDay(day), bot = botAt(day), held = new Map((bot?.rows ?? []).map(r => [r.t, r])), started = session(day, now()).phase !== 'before', mem = S.mem?.day === day ? S.mem : null, bench = { open: S.feed?.today?.d === day ? S.feed.today.hedge?.in : null };
  const main = (d?.rows ?? []).filter(x => x.main || held.has(x.t)), rest = (d?.rows ?? []).filter(x => !main.includes(x)), extra = [...held.values()].filter(r => !main.some(x => x.t === r.t));
  const pts = [...main.map(x => { const h = held.get(x.t), ex = h ? h.ex : d.done ? x.ex ?? null : liveRow(mem, x.t, bench).ex; return { t: x.t, score: x.score, ex, held: !!h }; }), ...extra.map(r => ({ t: r.t, score: r.score ?? 3, ex: r.ex, held: true }))];
  const byEx = started && pts.some(p => p.ex !== null);
  // первыми подписываются бумаги бота, затем — по скору: порядок списка
  pts.sort((a, b) => b.held - a.held || (b.score ?? 0) - (a.score ?? 0));
  const spot = layout(pts.map(p => ({ ...p, r: byEx ? (p.ex === null ? 0.55 : 0.55 + Math.max(-1, Math.min(1, p.ex / 0.05)) * 0.36) : [0.92, 0.84, 0.66, 0.46, 0.27][p.score] ?? 0.6 })), size);
  const dot = spot.map(p => `<span class="blip${p.held || !byEx ? '' : ' dim'}${byEx && p.ex !== null ? (p.ex >= 0 ? ' up' : ' dn') : ''} ${p.side ?? 'mute'}" style="left:${((p.x / size) * 100).toFixed(1)}%;top:${((p.y / size) * 100).toFixed(1)}%;--d:${(((p.a + Math.PI / 2) / (2 * Math.PI) + 2) % 1 * 6 - 6).toFixed(2)}s" title="${esc(p.t)}${p.ex !== null ? `: ${fmtPct(p.ex, 2)} к IWM` : `, скор ${p.score}`}"><i></i>${p.side ? `<b>${esc(p.t)}</b>` : ''}</span>`).join('');
  // бумаги вне списка — приглушённые точки без подписи: видно, из скольких выбрано
  const names2 = spot.filter(p => p.side).map(p => labelBox(p, p.side)), free = (x, y) => !names2.some(b => x > b.x0 - 6 && x < b.x1 + 6 && y > b.y0 - 5 && y < b.y1 + 5) && !spot.some(p => Math.hypot(p.x - x, p.y - y) < 14);
  const faint = rest.slice(0, 16).map((x, i) => {
    const ex = byEx ? (d.done ? x.ex ?? null : liveRow(mem, x.t, bench).ex) : null, r = byEx ? 0.55 + Math.max(-1, Math.min(1, (ex ?? 0) / 0.05)) * 0.36 : 0.78 + (i % 3) * 0.08, xy = a => [size / 2 + Math.cos(a) * r * size / 2, size / 2 + Math.sin(a) * r * size / 2], a = [0, 0.15, -0.15, 0.3, -0.3, 0.5].map(d => 0.4 + i * 2.39996 + d).find(q => free(...xy(q)));
    if (a === undefined) return '';
    const [sx, sy] = xy(a);
    return `<i class="speck" style="left:${((sx / size) * 100).toFixed(1)}%;top:${((sy / size) * 100).toFixed(1)}%" title="${esc(x.t)}, вне списка"></i>`;
  }).join('');
  return { html: `<div class="scope${byEx ? ' ex' : ''}">${faint}<i class="ring r1"></i><i class="ring r2"></i><i class="ring r3"></i><i class="ring rz"></i><i class="sweep"></i>${dot}</div>`,
    cap: !pts.length ? 'бумаг нет' : byEx ? 'снаружи яркого кольца — обгоняет IWM' : 'ближе к центру — выше скор' + (pts.length > 3 ? ', таких бот берёт первыми' : '') };
}
function renderNow() {
  const ms = now(), h = headline(ms), T = activeDay(ms), n = nyNow(ms), up = !isMarketClosed(n.day) && n.min < OPEN_MIN ? n.day : nextMarketDay(n.day), day = T ?? up, open = T && session(T, ms).phase === 'open';
  $('#now-st').innerHTML = `<i class="${open ? 'on' : ''}${h.tone ? ' bad' : ''}"></i>${esc(h.state)}`;
  const r = radar(listDay(day) || botAt(day) ? day : currentDay() ?? day, Math.min(300, wide($('#scope')) || 300)), one = !T ? listDay(up)?.rows.filter(x => x.main) ?? [] : [];
  $('#scope').innerHTML = r.html; $('#scope-cap').textContent = r.cap;
  $('#now-t').textContent = h.title; $('#now-s').innerHTML = esc(h.sub) + (one.length === 1 ? ` ${story(one[0])}` : one.length > 1 ? ranks(one) : '');
  $('#now-p').innerHTML = schedule(day, ms);
}
// Кто впереди: бумаги по баллам, лучшие сверху
const ranks = rows => `<span class="ranks">${[4, 3, 2].map(n => [n, rows.filter(x => x.score === n)]).filter(x => x[1].length).map(([n, a]) => `<span>${dots(n)}<b>${a.slice(0, 12).map(x => esc(x.t)).join(' ')}${a.length > 12 ? ` и ещё ${a.length - 12}` : ''}</b></span>`).join('')}</span>`;
// Почему бумага в списке — одной фразой
const story = x => {
  const who = `${x.nWho > 1 ? `${plural(x.nWho, 'инсайдер', 'инсайдера', 'инсайдеров')}, среди них ` : ''}${ROLE[x.role] ?? 'инсайдер'} ${esc(nice(x.who?.[0] ?? ''))}`;
  return `${who[0].toUpperCase()}${who.slice(1)}, ${x.n > 1 ? plural(x.n, 'покупка', 'покупки', 'покупок') + ' на ' : ''}${fmtMoney(x.val)}.${x.dd <= -0.05 ? ` Цена на ${fmtShare(-x.dd)} ниже годового максимума.` : ''}`;
};

// ---------- 03: торги дня ----------
const scoreHint = x => {
  const p = S.morning?.params ?? {}, v = x.mx ?? x.val, tags = x.tags ?? [];
  const a = [v >= (p.scoreVal ?? 1e5) && 'покупка от $100 тыс.', v >= (p.bigVal ?? 1e6) && 'покупка от $1 млн', tags.includes('off') && 'покупал руководитель', tags.includes('deep') && 'цена ниже максимума больше чем на 30%'].filter(Boolean);
  return `Скор ${x.score} из 4: ${a.join(', ') || 'ни одного условия'}`;
};
const dash = why => `<span class="soft"${why ? ` title="${esc(why)}"` : ''}>—</span>`;
// Две полосы от общего нуля: бумага и IWM. Расстояние между их концами и есть перевес
const duel = (chg, iwm, k) => (chg === null || chg === undefined ? '<span class="du off"></span>' : `<span class="du" role="img" aria-label="бумага ${fmtPct(chg, 2)}${iwm != null ? `, IWM ${fmtPct(iwm, 2)}` : ''}"><i class="${chg >= 0 ? 'up' : 'dn'}" style="${side(chg, k)}"></i>${iwm != null ? `<i class="iwm" style="${side(iwm, k)}"></i>` : ''}</span>`);
// Одна строка: x — строка списка (у контура B её может не быть), r — результат, o — настройки
function rowHtml(i, sym, x, r, o) {
  const tags = x?.tags ?? [], who = x ? `${esc(trunc(nice(x.who?.[0] ?? ''), 24))}${x.nWho > 1 ? ` и ещё ${x.nWho - 1}` : ''}` : 'форма этого дня', tag = o.b ? 'контур B' : x?.fpi ? 'иностранная' : '';
  const role = x ? `${ROLE[x.role] ?? 'прочее'}${x.n > 1 ? `, ${plural(x.n, 'покупка', 'покупки', 'покупок')}` : ''}` : '';
  const a = `<td class="c-n">${String(i).padStart(2, '0')}</td><td class="c-t"><a href="#ticker/${encodeURIComponent(sym)}">${esc(sym)}</a>${tag ? `<em>${tag}</em>` : ''}<small title="${esc(x?.name ?? '')}">${esc(trunc(nice(x?.name ?? ''), 28))}</small></td><td class="c-who">${who}<small>${role}</small></td>`;
  const sc = `<td class="c-sc"${x ? ` title="${esc(scoreHint(x))}"` : ''}>${dots(r?.score ?? x?.score ?? 0)}</td>`;
  if (!o.cols) return `<tr>${a}${sc}<td class="num">${fmtMoney(x.val)}</td><td class="num c-x${tags.includes('deep') ? ' hot' : ''}">${fmtPct(x.dd, 0)}</td><td class="num c-x">${fmtMoney(x.dv)}</td><td class="num c-x">${x.at ? `${esc(x.at.slice(11, 16))}<small>${fmtDate(x.at.slice(0, 10))}</small>` : '—'}</td></tr>`;
  return `<tr class="${o.bot ? 'bot' : ''}">${a}${sc}<td class="num c-x">${x ? fmtMoney(x.val) : '—'}<small>${x ? `${fmtPct(x.dd, 0)} от макс.` : ''}</small></td><td class="c-du">${duel(r?.chg, o.b ? null : o.iwm, o.k)}</td>
    <td class="num c-px">${r?.now != null ? fmtPrice(r.now) : dash(r?.why)}<small>${r?.in != null ? `вход ${fmtPrice(r.in)}` : ''}</small></td><td class="num c-ch">${r?.chg != null ? fmtPct(r.chg, 2) : dash(r?.why)}</td>
    <td class="num c-ex ${cls((r?.ex ?? 0) * 100, 2)}">${r?.ex != null ? fmtPct(r.ex, 2) : dash(o.b ? 'покупка внутри дня: доходности IWM за те же часы нет' : r?.why)}</td><td class="num c-val ${r?.val != null ? cashCls(r.val) : ''}">${o.bot ? (r?.val != null ? cash(r.val) : dash('ждём цену')) : dash(o.why)}</td></tr>`;
}
function renderDay() {
  const day = currentDay(), d = day ? listDay(day) : null, bot = day ? botAt(day) : null, tb = $('#day-table');
  if (!day) { tb.innerHTML = '<tr><td class="empty">Список ещё не собран.</td></tr>'; return; }
  const s = session(day, now()), cols = !d ? !!bot : d.done || s.phase !== 'before', mem = S.mem?.day === day ? S.mem : null, bench = { open: S.feed?.today?.d === day ? S.feed.today.hedge?.in : null };
  const held = new Set((bot?.rows ?? []).map(r => r.t)), why = Object.fromEntries((bot?.skip ?? []).map(x => [x.t, 'Бот не взял: ' + (WHY_NOT[x.why] ?? WHY_NOT.other)]));
  // контур B покупает по форме этого же дня: её строка лежит в списке следующего
  const by = Object.fromEntries([...(S.morning?.days.find(x => x.date === day)?.rows ?? []), ...(d?.rows ?? [])].map(r => [r.t, r]));
  const result = x => (d.done ? (x.skip ? { why: SKIPPED[x.skip] ?? 'сделка пропущена' } : { in: x.o, now: x.c, chg: x.r, ex: x.ex }) : liveRow(mem, x.t, bench));
  const main = (d?.rows ?? []).filter(x => x.main && !held.has(x.t)), rest = (d?.rows ?? []).filter(x => !x.main && !held.has(x.t)), res = new Map(cols && d ? [...main, ...rest].map(x => [x.t, result(x)]) : []);
  // доходность IWM дня: у бота — от его исполнения, без бота — из итогов дня или живых цен
  const ip = pxNow(mem, 'IWM'), io = bench.open ?? mem?.o?.IWM, mi = ip && io ? ip / io - 1 : null, iwm = bot?.iwm ?? (d?.done ? d.rows.find(x => x.b != null)?.b ?? null : mi);
  const k = Math.max(0.01, Math.abs(iwm ?? 0), ...(bot?.rows ?? []).map(r => Math.abs(r.chg ?? 0)), ...main.map(x => Math.abs(res.get(x.t)?.chg ?? 0)));
  $('#day-t').textContent = fmtDateLong(day); $('#day-k').textContent = d ? `${fmtDow(day)}, формы от ${fmtDate(d.date)}` : `${fmtDow(day)}, сделки бота`;
  const hd = `<tr class="hd"><th class="c-n"></th><th>Бумага</th><th class="c-who">Кто купил</th><th class="c-sc">Скор</th>${cols ? `<th class="num c-x">Сумма</th><th class="c-du">Бумага и IWM</th><th class="num c-px">${d?.done || (bot?.rows.length && bot.rows.every(r => r.sold)) ? 'Выход' : 'Сейчас'}</th><th class="num c-ch">Изменение</th><th class="num c-ex">К IWM</th><th class="num c-val">Вклад</th>` : '<th class="num">Сумма</th><th class="num c-x">От макс.</th><th class="num c-x">Оборот</th><th class="num c-x">Подано</th>'}</tr>`;
  let i = 0, html = hd; const span = cols ? 10 : 8, note = t => `<tr class="grp"><td colspan="${span}">${t}</td></tr>`;
  if (cols && bot?.rows.length) html += bot.rows.map(r => rowHtml(++i, r.t, by[r.t], r, { cols, bot: true, b: r.b, iwm, k })).join('');
  else if (cols && bot && bot.phase !== 'wait') html += note('Бот в этот день ничего не купил');
  if (cols && held.size && main.length) html += note('Остальные из списка, бот берёт до трёх в день');
  html += main.map(x => rowHtml(++i, x.t, x, res.get(x.t), { cols, iwm, k, why: why[x.t] })).join('');
  if (!i) html += `<tr><td class="empty" colspan="${span}">Бумаг со скором от 2 в этот день нет.</td></tr>`;
  tb.className = 'tbl' + (cols ? ' res' : ''); tb.innerHTML = html;
  $('#day-sum').hidden = !(cols && traded(bot));
  if (cols && traded(bot)) {
    const q = (a, v, c = '') => `<div class="q"><span>${a}</span><strong class="${c}">${v}</strong></div>`, all = bot.rows.every(r => r.val != null) ? bot.rows.reduce((a, r) => a + r.val, 0) : null;
    $('#day-sum').innerHTML = q('Итог дня', bot.r !== null ? cash(bot.r) : '…', bot.r !== null ? cashCls(bot.r) : '') + q(plural(bot.rows.length, 'бумага', 'бумаги', 'бумаг'), all !== null ? cash(all) : '…', all !== null ? cashCls(all) : '') + q('Хедж, шорт IWM', !bot.hedged ? 'не было' : bot.hedge !== null ? cash(bot.hedge) : '…', bot.hedge !== null ? cashCls(bot.hedge) : '') + q('IWM за день', bot.iwm != null ? fmtPct(bot.iwm, 2) : '…');
  }
  $('#day-rest').hidden = !rest.length;
  if (rest.length) {
    const nf = rest.filter(x => x.fpi).length, ns = rest.length - nf, kr = Math.max(0.01, Math.abs(iwm ?? 0), ...rest.map(x => Math.abs(res.get(x.t)?.chg ?? 0)));
    $('#day-rest summary span').textContent = [ns && `скор 0–1: ${ns}`, nf && `иностранные: ${nf}`].filter(Boolean).join(', ');
    $('#rest-table').className = tb.className; $('#rest-table').innerHTML = hd + rest.map((x, j) => rowHtml(j + 1, x.t, x, res.get(x.t), { cols, iwm, k: kr, why: why[x.t] })).join('');
  }
  $('#day-status').innerHTML = d || bot?.live ? dayStatus(d ?? { rows: [] }, day, s, bot) : 'Списка на этот день нет, показаны сделки бота.';
  const opts = allDays(), sel = $('#day-pick'), sig = opts.length + opts[0] + day;
  // список дат перерисовывается, только когда изменился: иначе он закрывался бы под рукой
  if (sel.dataset.sig !== sig) { sel.innerHTML = opts.map(o => `<option value="${o}"${o === day ? ' selected' : ''}>${fmtDateLong(o)}</option>`).join(''); sel.dataset.sig = sig; }
  const at = opts.indexOf(day); $('#day-prev').disabled = at >= opts.length - 1; $('#day-next').disabled = at <= 0;
}
// Строка под таблицей: откуда числа и почему чего-то нет. Живые столбцы никогда не пропадают молча
function dayStatus(d, day, s, bot) {
  if (d.done) return bot?.rows.length ? 'У бумаг бота цены его исполнения, у остальных цены открытия и закрытия дня.' : 'Цены открытия и закрытия дня.';
  if (s.phase === 'before') return `Покупка на аукционе открытия, заявки до 09:28. Продажа на закрытии, заявки до ${mocCutoffEt(day) ?? '15:50'} по Нью-Йорку${s.short ? '; день короткий, биржа закроется в 13:00' : ''}.`;
  if (s.phase === 'past') return 'Итог появится после ночной сборки, около 22:15 по Нью-Йорку.';
  // у бумаг бота и у IWM при открытом хедже вход известен из исполнения, открытие Yahoo им не нужно
  const known = new Set([...(bot?.rows ?? []).map(r => ySym(r.t)), ...(S.feed?.today?.d === day && S.feed.today.hedge ? ['IWM'] : [])]);
  const want = [...new Set([...d.rows.map(r => ySym(r.t)), 'IWM'])], got = want.filter(x => known.has(x) || (S.mem?.day === day && S.mem.o[x])).length;
  const at = S.priceAt ? new Date(S.priceAt).toLocaleTimeString('ru-RU') : null, old = S.priceAt && now() - S.priceAt > 150000, late = S.feedOld && S.feed ? ' <b class="warn">Сводка бота не обновляется</b>, его покупки и продажи могут быть показаны не все.' : '';
  if (S.priceErr && !S.priceAt) return `<b class="warn">Цен пока нет:</b> ${esc(S.priceErr)}. Повтор каждые 20 секунд.`;
  const head = S.priceErr || old && s.phase === 'open' ? `<b class="warn">Цены не обновляются с ${at}</b>, показаны последние.` : at ? `Цены на ${at}${s.phase === 'open' ? ', обновляются каждые 20 секунд' : ', биржа закрыта'}.` : 'Загружаю цены…';
  return `${head}${late}${at && got < want.length ? ` Открытие известно у ${got} из ${want.length}: без него «к IWM» не считается.` : ''}`;
}
const goDay = d => { S.day = d; render(); $('#p-day').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); };
const move = k => { const o = allDays(), i = o.indexOf(currentDay()) + k; if (o[i]) { S.day = o[i]; render(); } };
$('#day-prev').addEventListener('click', () => move(1));
$('#day-next').addEventListener('click', () => move(-1));
$('#day-pick').addEventListener('change', e => { S.day = e.target.value; render(); });
$('#tab-morning').addEventListener('click', e => { const d = e.target.closest('[data-day]')?.dataset.day; if (d) goDay(d); });

// ---------- 05: по дням ----------
function renderCalendar() {
  const el = $('#cal'); if (!S.feed) { el.closest('.panel').hidden = true; return; } el.closest('.panel').hidden = false;
  const lv = liveToday(now()), by = new Map(S.feed.days.map(d => [d.d, d.r])); if (lv) by.set(lv.d, lv.r);
  const last = [...by.keys()].sort().at(-1), add = (iso, k) => { const x = new Date(iso + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
  const mon = add(last, -((new Date(last + 'T00:00:00Z').getUTCDay() + 6) % 7)), max = Math.max(...[...by.values()].map(Math.abs), 1e-9), sel = currentDay();
  let html = ['пн', 'вт', 'ср', 'чт', 'пт'].map(x => `<span class="cal-h">${x}</span>`).join('');
  for (let w = 5; w >= 0; w--) for (let i = 0; i < 5; i++) {
    const d = add(mon, i - 7 * w), r = by.get(d), num = Number(d.slice(8));
    if (r === undefined) { html += `<span class="cell off" title="${fmtDateLong(d)}${isMarketClosed(d) ? ': биржа закрыта' : ''}"><small>${num}</small></span>`; continue; }
    // яркость — корень из доли от лучшего дня: малые дни видны, большие не слепят
    const a = Math.round(8 + 38 * Math.sqrt(Math.abs(r) / max)), usd = r * S.feed.cap, short = !inUsd() ? fmtPct(r, 1) : Math.abs(usd) >= 999.5 ? `${fmtSgn(usd / 1000, 1)}к` : fmtSgn(usd, 0);
    html += `<button type="button" class="cell ${r >= 0 ? 'up' : 'dn'}${d === sel ? ' sel' : ''}" style="--a:${a}%;--l:${a + 22}%" data-day="${d}" title="${fmtDateLong(d)}: ${cash(r)}"><small>${num}</small><b>${short}</b></button>`;
  }
  el.innerHTML = html;
}

// ---------- 06: запас до остановки ----------
function renderStop() {
  const t = S.feed ? totals(S.feed) : null, chk = S.split?.check ?? null, e = t?.edge?.n ? t.edge : chk?.n ? { n: chk.n, net: chk.net } : null, el = $('#stop');
  if (!e) { el.closest('.panel').hidden = true; return; } el.closest('.panel').hidden = false;
  const stages = chk?.stages ?? [], act = stages.filter(x => x[0] <= e.n).at(-1), next = stages.find(x => x[0] > e.n), stop = (act ?? next)?.[1] ?? null;
  const w = Math.max(240, wide(el)), H = 92, y = 40, lo = Math.min(-0.006, e.net - 0.001), hi = Math.max(0.006, e.net + 0.002), X = v => +(((v - lo) / (hi - lo)) * w).toFixed(1), xn = X(e.net), marks = [];
  for (let v = Math.ceil(lo * 1000); v <= hi * 1000 + 1e-6; v += 1) marks.push(v / 1000);
  $('#stop-n').innerHTML = fmtPct(e.net, 2); $('#stop-n').className = 'big2 ' + cls(e.net * 100, 2);
  el.innerHTML = `<svg viewBox="0 0 ${w} ${H}" width="${w}" height="${H}" role="img" aria-label="Перевес сделки к IWM ${fmtPct(e.net, 2)}${stop === null ? '' : `, остановка при ${fmtPct(stop, 2)}`}">
    ${stop === null ? '' : `<rect x="0" y="${y - 15}" width="${X(stop)}" height="30" class="z0"/>`}<rect x="${X(0)}" y="${y - 15}" width="${w - X(0)}" height="30" class="z2"/>
    ${marks.map(v => `<line x1="${X(v)}" x2="${X(v)}" y1="${y - (Math.round(v * 1000) % 5 ? 4 : 9)}" y2="${y + (Math.round(v * 1000) % 5 ? 4 : 9)}" class="tk"/>`).join('')}<line x1="0" x2="${w}" y1="${y}" y2="${y}" class="tk"/>
    ${stop === null ? '' : `<line x1="${X(stop)}" x2="${X(stop)}" y1="${y - 22}" y2="${y + 22}" class="st"/><text x="${X(stop)}" y="${y + 42}" class="ax st-t" text-anchor="middle">стоп ${fmtPct(stop, 2)}</text>`}
    <line x1="${X(0)}" x2="${X(0)}" y1="${y - 22}" y2="${y + 22}" class="zr"/><text x="${X(0)}" y="${y + 42}" class="ax" text-anchor="middle">0</text>
    <line x1="${xn}" x2="${xn}" y1="${y - 26}" y2="${y + 26}" class="pin"/><circle cx="${xn}" cy="${y}" r="4.5" class="end"/></svg>`;
  const seg = next ? Array.from({ length: 24 }, (_, i) => `<i class="${i < Math.round((e.n / next[0]) * 24) ? 'on' : ''}"></i>`).join('') : '';
  $('#stop-p').innerHTML = stop === null ? '' : `${seg ? `<div class="seg24" role="img" aria-label="${e.n} из ${next[0]} сделок">${seg}</div>` : ''}<p>${next && !act ? `Первая проверка после ${next[0]} сделок, сейчас ${e.n}. ` : ''}Если средний перевес окажется ниже ${fmtPct(stop, 2)}, бот остановится сам.</p>`;
}

// ---------- 07: слагаемые ----------
function renderParts() {
  const el = $('#parts'); if (!S.feed) { el.closest('.panel').hidden = true; return; } el.closest('.panel').hidden = false;
  const t = totals(S.feed), rows = [['Акции', t.stocks, `${plural(t.nMain, 'сделка', 'сделки', 'сделок')} из утреннего списка`], ['Хедж', t.hedge, 'шорт IWM на сумму покупок'], ['Контур B', t.b, `${plural(t.nB, 'покупка', 'покупки', 'покупок')} днём, по свежей форме`]], k = Math.max(...rows.map(r => Math.abs(r[1])), 1e-9), neg = rows.some(r => r[1] < 0);
  $('#parts-n').textContent = cash(t.r);
  el.innerHTML = rows.map(([a, v, s]) => `<div class="pt"><div><b>${a}</b><strong class="${cashCls(v)}">${cash(v)}</strong></div><span class="pb${neg ? ' mid' : ''}"><i class="${v >= 0 ? 'ac' : 'dn'}" style="${neg ? side(v, k) : `left:0;width:${((Math.abs(v) / k) * 100).toFixed(1)}%`}"></i></span><small>${s}</small></div>`).join('');
}

// ---------- 08: сигнал ----------
const H_WORD = { normal: 'Норма', watch: 'Наблюдение', alarm: 'Тревога', nodata: 'Мало данных' };
const H_TEXT = {
  normal: 'Перевес списка в обычной полосе, менять ничего не нужно. Статус смотрит на полгода: слабые недели его не сдвигают.',
  watch: 'Перевес заметно ниже обычного, так бывает раз в три года. Ступень не поднимать, торговать как есть.',
  alarm: 'Такое отставание бывает раз в десять лет. Бота — на малую ступень и разбирать причину.',
  nodata: 'Данных пока мало, статус не определяется.',
};
function renderSignal() {
  const m = S.morning, h = m?.health, c = m?.counter, t = S.feed ? totals(S.feed) : null, st = H_WORD[h?.status] ? h.status : 'nodata';
  if (!m) return;
  $('#sig-t').textContent = H_WORD[st]; $('#sig-t').className = 'st-' + st; $('#sig-s').textContent = H_TEXT[st];
  if (h) $('#sig-line').innerHTML = zLine(h, Math.max(260, wide($('#sig-line'))));
  const from = x => (x ? `с ${fmtDate(x)}` : ''), chk = S.split?.check;
  const rows = [t?.edge.n ? ['Бот', `до трёх лучших в день, ${from(t.since)}`, t.edge.n, t.edge.mean, t.edge.net] : chk?.n ? ['Бот', `до трёх лучших в день, ${from(chk.since)}`, chk.n, chk.gross, chk.net] : null,
    c?.main?.n ? ['Весь список', `скор от 2, ${from(c.from)}`, c.main.n, c.main.iwm.mean, c.main.iwm.net] : null, c?.all?.n ? ['Все от $10 млн', `любой скор, ${from(c.from)}`, c.all.n, c.all.iwm.mean, c.all.iwm.net] : null,
  ].filter(Boolean);
  $('#sig-table').innerHTML = '<tr class="hd"><th>К IWM на одну сделку</th><th class="num">Сделок</th><th class="num c-g">До издержек</th><th class="num">После издержек</th></tr>' + rows.map(r => `<tr><td>${r[0]}<small>${r[1]}</small></td><td class="num">${fmtNum(r[2])}</td><td class="num c-g">${fmtPct(r[3], 2)}</td><td class="num ${cls(r[4] * 100, 2)}">${fmtPct(r[4], 2)}</td></tr>`).join('');
  if (h) {
    const p = h.params ?? {}, sp = h.spread ?? {}, q = (a, v, s2) => `<div class="q"><span>${a}</span><strong>${v}</strong><small>${s2}</small></div>`;
    $('#sig-kv').innerHTML = q('За полгода', fmtPct(h.m, 2), `обычно ${fmtPct(p.mu0, 2)}`) + q('Скор различает', Number.isFinite(sp.diff) ? `${fmtSgn(sp.diff * 100, 2)}` : '—', 'п.п., обычно 0,26–0,29');
  }
}
function zLine(h, w) {
  const pts = (h.series ?? []).filter(x => Number.isFinite(x.z)), n = pts.length, p = h.params ?? {};
  if (n < 2) return '';
  const H = 168, R = 104, zw = p.zWatch ?? -1.55, za = p.zAlarm ?? -2.25, lo = Math.min(-3, ...pts.map(x => x.z)), hi = Math.max(2, ...pts.map(x => x.z)) + 0.2, X = i => 4 + (i / (n - 1)) * (w - R - 8), y = z => (8 + (1 - (z - lo) / (hi - lo)) * (H - 34)).toFixed(1);
  const line = (z, c, text) => `<line x1="0" x2="${w - R}" y1="${y(z)}" y2="${y(z)}" class="${c}"/><text x="${w - R + 12}" y="${+y(z) + 4}" class="ax">${text}</text>`;
  return `<svg viewBox="0 0 ${w} ${H}" width="${w}" height="${H}" role="img" aria-label="Перевес списка против обычного по дням: сейчас ${H_WORD[h.status] ?? ''}"><rect x="0" y="${y(za)}" width="${w - R}" height="${(+y(lo) - +y(za)).toFixed(1)}" class="z0"/>
    ${line(0, 'g0', 'обычно')}${line(zw, 'gw', 'наблюдение')}${line(za, 'ga', 'тревога')}<polyline points="${pts.map((x, i) => `${X(i).toFixed(1)},${y(x.z)}`).join(' ')}" class="ln"/><circle cx="${X(n - 1).toFixed(1)}" cy="${y(pts[n - 1].z)}" r="10" class="halo"/><circle cx="${X(n - 1).toFixed(1)}" cy="${y(pts[n - 1].z)}" r="3.6" class="end"/>
    <text x="0" y="${H - 5}" class="ax">${fmtDate(pts[0].d)}</text><text x="${w - R}" y="${H - 5}" class="ax" text-anchor="end">${fmtDate(pts[n - 1].d)}</text></svg>`;
}

// ---------- 10: если бы бот брал иностранные ----------
function renderFpi() {
  const el = $('#p-fpi'), x = S.feed ? cleanFpi(S.feed.fpi) : null;
  if (!x) { el.hidden = true; return; } el.hidden = false;
  const c = v => cash(v / S.feed.cap), k = v => cashCls(v / S.feed.cap), legs = a => a.map(([t, v]) => `${esc(t)} <span class="${k(v)}">${c(v)}</span>`).join(', ') || '—', big = Math.max(Math.abs(x.inUsd), Math.abs(x.outUsd), 1);
  $('#fpi-t').textContent = c(x.usd); $('#fpi-t').className = 'big2 ' + k(x.usd);
  $('#fpi-s').textContent = `на столько ${x.usd < 0 ? 'меньше' : 'больше'} заработал бы бот с ${fmtDate(x.from)}, если бы иностранные бумаги стояли в общей очереди. ` + (x.lo <= 0 && x.hi >= 0 ? `Пока это может быть случайностью: разброс от ${c(x.lo)} до ${c(x.hi)}.` : `Разброс от ${c(x.lo)} до ${c(x.hi)}.`);
  $('#fpi-parts').innerHTML = [['Попали бы в план', x.in, x.inUsd, `из ${x.ev}, прошедших фильтры бота`], ['Вытеснили бы', x.out, x.outUsd, 'столько эти бумаги принесли сами']]
    .map(([a, n, v, s]) => `<div class="pt"><div><b>${a} ${n}</b><strong class="${k(v)}">${c(v)}</strong></div><span class="pb mid"><i class="${v >= 0 ? 'ac' : 'dn'}" style="${side(v, big)}"></i></span><small>${s}</small></div>`).join('');
  $('#fpi-n').textContent = plural(x.rows.length, 'день', 'дня', 'дней');
  $('#fpi-table').innerHTML = '<tr class="hd"><th>День</th><th>Попали бы</th><th>Вытеснили бы</th><th class="num">Разница</th></tr>' + [...x.rows].reverse().map(r => `<tr><td>${fmtDate(r.d)}</td><td>${legs(r.in)}</td><td>${legs(r.out)}</td><td class="num ${k(r.usd)}">${c(r.usd)}</td></tr>`).join('');
  $('#fpi-note').textContent = `Расчёт, а не сделки: правила и размеры бота, капитал от $100 тыс., с хеджем и комиссиями. Отказы IBKR не учтены. Посчитано ${plural(x.n, 'день', 'дня', 'дней')} по ${fmtDate(x.upTo)}.` + (x.miss.length ? ` Не посчитано: ${x.miss.map(d => fmtDate(d)).join(', ')}.` : '');
}

// ---------- 09: лучшие и худшие ----------
function renderBest() {
  const card = $('#p-best'); if (!S.feed) { card.hidden = true; return; } card.hidden = false;
  const tr = S.feed.days.flatMap(d => d.tr.map(t => ({ ...t, d: d.d }))).sort((a, b) => b.net - a.net), half = Math.min(7, tr.length >> 1), k = Math.max(...tr.map(t => Math.abs(t.net)), 1e-9);
  const row = x => `<button type="button" class="bw" data-day="${x.d}" title="${fmtDateLong(x.d)}: ${esc(x.t)} ${fmtPct(x.ret, 2)}, ${cash(x.net)}"><b>${esc(x.t)}</b><span>${fmtDate(x.d)}</span><span class="pb mid"><i class="${x.net >= 0 ? 'up' : 'dn'}" style="${side(x.net, k)}"></i></span><strong class="${cashCls(x.net)}">${cash(x.net)}</strong></button>`;
  $('#best').innerHTML = tr.slice(0, half).map(row).join('') + '<p class="cut"></p>' + (half ? tr.slice(-half) : []).map(row).join('');
}

// ---------- 11: теневые варианты ----------
const SHADOW = {
  'K8_f1/8': ['До 8 бумаг в день', 'по восьмой части капитала на каждую'], 'K3_f0.5': ['До половины капитала на бумагу', 'бумаг по-прежнему до трёх'], score3: ['Только скор от 3', 'бумаги со скором 2 пропускаются'],
  old_order: ['Прежняя очередь', 'повторы не уступают место новым, качество не учитывается'], no_quality: ['Без правила качества', 'качество не меняет ни размер, ни очередь'], no_strong: ['Без мест для сильных', 'без лишних мест и добавки денег сильным сделкам'],
};
// Вывод и разброс — от 20 дней и 10 расхождений с планом: в первые дни разброс обманчиво узкий, в самый первый он — одна точка
const shEnough = r => r.n >= 20 && r.nz >= 10;
function renderShadow() {
  const el = $('#p-shadow'), rows = S.feed ? cleanShadow(S.feed.shadow) : null;
  if (!rows) { el.hidden = true; return; } el.hidden = false;
  const c = v => cash(v / S.feed.cap), k = v => cashCls(v / S.feed.cap), any = rows.some(shEnough), big = Math.max(1, ...rows.map(r => Math.abs(r.usd - r.base))), sure = r => shEnough(r) && (r.lo > 0 || r.hi < 0);
  const good = rows.filter(r => sure(r) && r.lo > 0), bad = rows.filter(r => sure(r) && r.hi < 0), nm = r => SHADOW[r.k]?.[0] ?? r.k;
  $('#sh-t').textContent = good.length ? `Лучше плана бота: ${good.map(nm).join(', ')}` : any ? 'Ни один вариант не обгоняет бота надёжно' : 'Данных для вывода пока мало';
  $('#sh-s').textContent = 'Те же сигналы, другие правила. Бот считает их каждый день, но не торгует.' + (bad.length ? ` Заметно хуже плана: ${bad.map(nm).join(', ')}.` : '') + (rows.some(r => r.st) ? ' У плана бота есть добавочные места и больше денег для сильных сделок, у вариантов — нет: часть разницы от этого.' : '');
  $('#sh-table').innerHTML = '<tr class="hd"><th>Вариант</th><th class="num c-x">Дней</th><th class="num c-x">Принёс бы</th><th class="num c-x">План бота</th><th class="num">Разница</th><th class="c-x"></th><th class="num">Разброс 99%</th></tr>' + rows.map(r => {
    const d = r.usd - r.base, [a, s] = SHADOW[r.k] ?? [r.k, `до ${r.K} бумаг, до ${fmtShare(r.f)} капитала на каждую`];
    return `<tr><td>${esc(a)}<small>${esc(s)}, с ${fmtDate(r.from)}</small></td><td class="num c-x">${r.n}</td><td class="num c-x ${k(r.usd)}">${c(r.usd)}</td><td class="num c-x ${k(r.base)}">${c(r.base)}</td><td class="num c-val ${k(d)}">${c(d)}</td><td class="c-x shb"><span class="pb mid"><i class="${d >= 0 ? 'up' : 'dn'}" style="${side(d, big)}${sure(r) ? '' : ';opacity:.45'}"></i></span></td><td class="num">${shEnough(r) ? `${c(r.lo)}<small class="num">до ${c(r.hi)}</small>` : '—<small class="num">мало данных</small>'}</td></tr>`;
  }).join('');
}

// ---------- 04: всплеск покупок инсайдеров ----------
function renderSurge() {
  const el = $('#p-surge'), b = S.stats?.breadth, s = b ? surgeState(b) : null;
  if (!s) { el.hidden = true; return; } el.hidden = false;
  const on = s.kind === 'on' || s.kind === 'forming', cur = s.cur, M = x => monthRu(x), up = t => t[0].toUpperCase() + t.slice(1), per = s.start === s.m ? M(s.m) : `${M(s.start)} – ${M(s.m)}`;
  const w = s.weak ? 'слабый ' : '';
  $('#sg-st').textContent = { on: s.weak ? 'Слабый всплеск' : 'Всплеск', forming: s.weak ? 'Слабый всплеск' : 'Порог пройден', after: 'Год после всплеска', none: 'Обычный уровень' }[s.kind]; $('#sg-st').classList.toggle('hot', s.kind !== 'none');
  $('#sg-t').textContent = { on: `Есть ${w}всплеск: ${per}`, forming: `Есть ${w}всплеск: ${per}, месяц ещё идёт`, after: `Всплеск был: ${per}`, none: 'Всплеска покупок нет' }[s.kind];
  const lvl = `За три месяца в сумме ${plural(s.b3, 'компания', 'компании', 'компаний')} с покупками инсайдеров${s.need ? ` при пороге ${fmtNum(s.need)}` : ''} (купили в двух месяцах — считается дважды).`, soft = on && s.weak ? ` Порог взят на фоне тихих лет: в сравнении с пятью годами, а не с тремя, показатель всего ${fmtSgn(s.z5, 1)} — меньше ${fmtNum(s.thr)}.` : '';
  $('#sg-s').textContent = { on: lvl + soft, forming: `${lvl} До конца месяца число может только расти.${soft}`, after: `Сейчас всплеска нет. Рынок после прошлых всплесков мерили за год от первого месяца, ${s.left === 1 ? 'остался' : 'осталось'} ${plural(s.left, 'месяц', 'месяца', 'месяцев')}.`,
    none: `${lvl} Всплеск бывает раз в несколько лет.` }[s.kind] + (cur && s.kind === 'on' ? ` ${up(M(cur.m))} ${cur.z >= s.thr ? 'тоже выше порога' : 'ещё идёт, его число неполное'}.` : '');
  $('#sg-zm').textContent = s.kind === 'forming' ? '' : `, ${M(s.at)}`;
  $('#sg-z').innerHTML = fmtSgn(s.z, 2); $('#sg-z').className = 'huge sg-n' + (on ? ' hot' : '');
  $('#sg-chart').innerHTML = surgeBars(b, Math.max(260, wide($('#sg-chart'))));
  // Случай определяет просадка на конец первого месяца всплеска (так мерили); пока он идёт — нынешняя. Без всплеска не отмечен ни один случай
  const now1 = s.kind === 'forming' && s.start === s.m, d = s.kind === 'none' ? null : now1 ? S.market?.dd : S.market?.ends?.[s.start], here = Number.isFinite(d) ? d <= DEEP : null;
  const pc = -d * 100, dg = d > DEEP ? [0, 1, 2].find(k => Number(pc.toFixed(k)) < -DEEP * 100) ?? 2 : 0, lvl500 = pc < 0.5 ? 'на максимуме' : `на ${fmtShare(-d, dg)} ниже максимума`;   // 9,6% не пишется как «10%» рядом с «меньше 10%»
  const card = (deep, name) => { const a = after(deep); return `<div class="pt${here === deep ? ' here' : ''}"><div><b>${name}</b><strong class="${cls(a.mean * 100, 0)}">${fmtPct(a.mean, 0)}</strong></div><small>за год в среднем${a.mean < USUAL ? ', меньше обычного' : ''}, в плюсе ${a.up} из ${a.n}${here === deep ? (now1 ? `. Сейчас так: S&P 500 ${lvl500}` : `. В этот раз так: на конец первого месяца S&P 500 был ${lvl500}`) : ''}</small></div>`; };
  $('#sg-parts').innerHTML = card(true, 'Рынок уже упал на 10% и больше') + card(false, 'Рынок упал меньше чем на 10%');
  const p = (v, c = '') => `<td class="num ${c} ${v === null ? '' : cls(v * 100, 0)}">${v === null ? '—' : fmtPct(v, 0)}</td>`;
  $('#sg-n').textContent = `${EPISODES.length} с 1982 года`;
  $('#sg-table').innerHTML = '<tr class="hd"><th>Всплеск</th><th class="num">Рынок до него</th><th class="num c-x">Через 3 мес.</th><th class="num">Через год</th><th class="num">Худшее за год</th></tr>'
    + [...EPISODES].reverse().map(e => `<tr><td>${e.at}</td><td class="num">${fmtPct(e.dd, 0)}</td>${p(e.m3, 'c-x')}${p(e.m12)}${p(e.low)}</tr>`).join('');
}
function surgeBars(b, w) {
  const h = b.history.filter(x => Number.isFinite(x.z) && !(x.p && x.z < b.thr)), n = h.length, H = 176, R = 74, lo = Math.min(-1.5, ...h.map(x => x.z)), hi = Math.max(b.thr + 0.6, ...h.map(x => x.z + 0.3)), y = z => +(8 + (1 - (z - lo) / (hi - lo)) * (H - 36)).toFixed(1), st = (w - R) / n;
  const line = (z, c, t) => `<line x1="0" x2="${w - R}" y1="${y(z)}" y2="${y(z)}" class="${c}"/><text x="${w - R + 10}" y="${y(z) + 4}" class="ax">${t}</text>`;
  const ticks = h.map((x, i) => (x.m.endsWith('-01') ? `<text x="${(i * st).toFixed(1)}" y="${H - 5}" class="ax">${x.m.slice(0, 4)}</text>` : '')).join('');
  return `<svg viewBox="0 0 ${w} ${H}" width="${w}" height="${H}" role="img" aria-label="Число покупающих компаний против обычного по месяцам, последний месяц ${fmtNum(h.at(-1).z, 2)}, порог ${b.thr}">${line(0, 'g0', 'обычно')}${line(b.thr, 'gw', 'всплеск')}
    ${h.map((x, i) => `<rect x="${(i * st).toFixed(1)}" y="${Math.min(y(x.z), y(0))}" width="${Math.max(2, st - 2).toFixed(1)}" height="${Math.max(1, Math.abs(y(x.z) - y(0))).toFixed(1)}" class="sgb${x.z >= b.thr ? ' hot' : ''}${x.p ? ' part' : ''}"><title>${monthRu(x.m)}: ${fmtSgn(x.z, 2)}, компаний ${x.b}${x.p ? ', месяц ещё идёт' : ''}</title></rect>`).join('')}${ticks}</svg>`;
}

// ---------- 12: все сделки ----------
function renderLog() {
  const card = $('#log-card'); if (!S.feed) { card.hidden = true; return; } card.hidden = false;
  $('#log-n').textContent = `${plural(S.feed.days.reduce((a, d) => a + d.tr.length, 0), 'сделка', 'сделки', 'сделок')} за ${plural(S.feed.days.length, 'день', 'дня', 'дней')}`;
  if (!card.open) return;
  const cell = (c, v, k = '') => `<td class="num ${c} ${k}">${v}</td>`;
  $('#log').innerHTML = '<tr class="hd"><th>Бумага</th><th class="num c-x">Доля</th><th class="num c-x">Вход</th><th class="num c-x">Выход</th><th class="num c-x">Изменение</th><th class="num">К IWM</th><th class="num">Вклад</th></tr>'
    + [...S.feed.days].reverse().map(d => `<tr class="grp day"><td>${fmtDateLong(d.d)}</td>${cell('c-x', '').repeat(4)}${cell('', '')}${cell('', cash(d.r), cashCls(d.r))}</tr>`
      + d.tr.map(x => `<tr><td class="c-t"><a href="#ticker/${encodeURIComponent(x.t)}">${esc(x.t)}</a>${x.b ? '<em>контур B</em>' : ''}</td>${cell('c-x', fmtShare(x.w))}${cell('c-x', fmtPrice(x.in))}${cell('c-x', fmtPrice(x.out))}${cell('c-x', fmtPct(x.ret, 2))}${cell('', x.ex != null ? fmtPct(x.ex, 2) : dash('покупка внутри дня: доходности IWM за те же часы нет'), cls((x.ex ?? 0) * 100, 2))}${cell('', cash(x.net), cashCls(x.net))}</tr>`).join('')
      + (d.hedge ? `<tr class="hdg"><td>Хедж</td>${cell('c-x', '').repeat(3)}${cell('c-x', d.iwm != null ? fmtPct(d.iwm, 2) : '')}${cell('', '')}${cell('', cash(d.hedge), cashCls(d.hedge))}</tr>` : '')).join('');
}
$('#log-card').addEventListener('toggle', renderLog);

// ---------- сборка экрана и опрос ----------
// Сбой одного раздела не гасит остальные
function render() {
  if (!visible()) return;
  for (const f of [renderTape, renderNow, renderMoney, renderDay, renderSurge, renderCalendar, renderStop, renderParts, renderSignal, renderBest, renderFpi, renderShadow, renderLog]) { try { f(); } catch (e) { console.error('[экран]', f.name, e); } }
}
const visible = () => $('#tab-morning').classList.contains('active');
async function tick(force = false) {
  if (!visible() || S.locked || (document.visibilityState !== 'visible' && !force)) return;
  const ms = now(), T = activeDay(ms), open = T && session(T, ms).phase === 'open', due = (at, every) => force || ms - at >= every;
  const jobs = [];
  // список перечитывается и у давно открытой вкладки: раньше она до перезагрузки ждала цен за вчерашний день
  if (due(S.listAt, LIST_MS)) jobs.push(loadList().catch(e => { console.warn('[список]', e?.message ?? e); }));
  if (due(S.feedAt, T && nyNow(ms).min < closeMin(T) + 90 ? FEED_MS : FEED_IDLE_MS)) jobs.push(loadFeed());
  // уровень рынка — раз в час и у давно открытой вкладки; без него блок всплеска покажет оба случая
  if (due(S.marketAt, MARKET_MS)) { S.marketAt = ms; getJson(PANEL + '/market').then(x => { S.market = x; render(); }).catch(() => {}); }
  if (ms - S.statsAt >= MARKET_MS) loadStats();
  if (jobs.length) { await Promise.all(jobs); render(); }
  if (T && due(Math.max(S.priceAt, S.priceTry ?? 0), open || nyNow(ms).min < closeMin(T) + 20 ? PRICE_MS : PRICE_IDLE_MS)) { S.priceTry = ms; await loadPrices(); }
  render();
}
// счёт всплеска меняется раз в сутки: без перечитывания открытая вкладка и в январе писала бы «декабрь, месяц ещё идёт»
function loadStats() { S.statsAt = now(); getJson('data/stats.json').then(x => { S.stats = x; render(); }).catch(() => { /* блок появится или обновится позже */ }); }
export async function openToday(meta) {
  S.meta = meta;
  render();
  if (!S.stats) loadStats();
  await tick(true);
  if (!S.timer) S.timer = setInterval(tick, 5000);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') tick(true); });
addEventListener('focus', () => tick());
addEventListener('pageshow', e => { if (e.persisted) tick(true); });
{ let w = innerWidth, t; addEventListener('resize', () => { if (innerWidth === w) return; w = innerWidth; clearTimeout(t); t = setTimeout(render, 120); }); }
// Часы Нью-Йорка в шапке и свет за курсором — как в Nexus
const clockEl = $('#clock'), tickClock = () => { clockEl.textContent = 'NYC ' + new Date(now()).toLocaleTimeString('ru-RU', { timeZone: 'America/New_York' }); };
tickClock(); setInterval(tickClock, 1000);
if (matchMedia('(pointer: fine)').matches) addEventListener('pointermove', e => { document.documentElement.style.setProperty('--px', e.clientX + 'px'); document.documentElement.style.setProperty('--py', e.clientY + 'px'); }, { passive: true });
