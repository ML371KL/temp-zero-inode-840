// Живые цены утреннего списка: открытие дня D+1, которому можно верить (правка 11.12.2026 по слову владельца; разбор —
// audit-840-earlyexit-2026-12-11/REPORT.md, раздел 6). Котировка Yahoo v7 — основной путь воркера (worker/index.js) — в первые
// минуты сессии отдаёт ВЧЕРАШНЕЕ открытие при сегодняшних времени котировки и состоянии торгов: 11.12.2026 панель показала SKYD
// около +10% и MELI около +5% к IWM при настоящих +2,5% и +1,8% — у бумаг и у IWM стояли открытия 10.12. Запасной путь воркера —
// график (/quotes?src=chart, fetchChart) — отдаёт открытие, только если дневной бар начался не раньше текущей сессии. Поэтому
// открытие считается подтверждённым, только когда пришло путём графика и время котировки — сессия D+1; до подтверждения открытие,
// изменение и «к IWM» не показываются. Цена «сейчас» — из обычного опроса.
// Модуль страницы (как calendar.js и botsplit.js): ничего не импортирует, логика проверяется самотестами без браузера.

export const OPEN_CHART_EVERY_MS = 60000;   // график по неподтверждённым открытиям — не чаще раза в минуту
export const OPEN_MISMATCH = 0.005;         // открытие v7 дальше 0,5% от подтверждённого — предупреждение в консоль
export const OPEN_PENDING_HINT = 'открытие ещё не подтверждено';

// Дата котировки по Нью-Йорку: цена принадлежит своей сессии, а не местному дню
export const nyDate = sec => new Date(sec * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
// Тикер в виде воркера и Yahoo: BRK.B → BRK-B, как в сборке
export const ySym = t => String(t).replace(/[./]/g, '-');
const posNum = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

// Хранилище подтверждённых открытий одной сессии: { d1, o: { тикер: открытие }, warned: { тикер: true } }; другой день — новое
export function openStore(store, d1) {
  return store && store.d1 === d1 ? store : { d1, o: {}, warned: {} };
}

// Ответ воркера → подтверждённые открытия: только путь графика (src === 'chart' — и явный запрос графика, и обычный опрос, который
// воркер сам перевёл на график), открытие > 0, время котировки — сессия d1 (снимок из кэша прошлой сессии не годится).
// Подтверждённое открытие не перезаписывается. Возвращает тикеры, подтверждённые этим ответом.
export function confirmOpens(store, body, d1) {
  const got = [];
  if (!store || store.d1 !== d1 || body?.src !== 'chart' || !body.quotes || typeof body.quotes !== 'object') return got;
  for (const [sym, q] of Object.entries(body.quotes)) {
    if (!q || !posNum(q.o) || !posNum(q.t) || nyDate(q.t) !== d1) continue;
    if (!posNum(store.o[sym])) { store.o[sym] = q.o; got.push(sym); }
  }
  return got;
}

// Тикеры (в виде воркера), по которым открытие сессии ещё не подтверждено
export function pendingOpens(store, syms) {
  return [...new Set((syms ?? []).map(ySym))].filter(s => !posNum(store?.o?.[s]));
}

// Пора ли спрашивать график: не чаще раза в every миллисекунд с прошлого запроса
export const chartDue = (lastAt, now, every = OPEN_CHART_EVERY_MS) => !posNum(lastAt) || now - lastAt >= every;

// Живая котировка бумаги за сессию d1. null — цены сессии d1 нет: торги ещё не начались, котировка другого дня или её нет.
// o — подтверждённое открытие или null (ещё не подтверждено); v7o — открытие из котировки, для сверки; mismatch — v7o дальше
// OPEN_MISMATCH от подтверждённого (берётся подтверждённое).
export function liveQuote(live, store, sym, d1) {
  const s = ySym(sym);
  const x = live?.quotes?.[s];
  if (!x || !posNum(x.p) || (x.st !== 'REGULAR' && x.st !== 'POST') || !posNum(x.t) || nyDate(x.t) !== d1) return null;
  const o = store && store.d1 === d1 && posNum(store.o[s]) ? store.o[s] : null;
  const v7o = posNum(x.o) ? x.o : null;
  return { sym: s, p: x.p, t: x.t, st: x.st, o, v7o, mismatch: o !== null && v7o !== null && Math.abs(v7o / o - 1) > OPEN_MISMATCH };
}

// Три живые ячейки строки утреннего списка — «Открытие», «Сейчас» с изменением от открытия, «К IWM». lq — liveQuote бумаги (или
// null), bq — liveQuote IWM (или null); f — форматтеры страницы { esc, cls, fmtPrice, fmtPct }. Без подтверждённого открытия
// бумаги — «—» в открытии, изменении и «к IWM»; без подтверждённого открытия IWM — «—» в «к IWM».
export function liveCells(lq, bq, f) {
  if (!lq) return '<td class="num c-open muted">—</td><td class="num c-close muted">—</td><td class="num muted" title="Живой цены по этой бумаге сейчас нет">—</td>';
  if (lq.o === null) {
    const h = f.esc(OPEN_PENDING_HINT);
    return `<td class="num c-open muted" title="${h}">—</td><td class="num c-close">${f.fmtPrice(lq.p)}<span class="sub2 muted" title="${h}">—</span></td>`
      + `<td class="num muted" title="${h}">—</td>`;
  }
  const chg = lq.p / lq.o - 1;
  const bchg = bq && bq.o !== null ? bq.p / bq.o - 1 : null;
  const ex = bchg === null ? null : chg - bchg;
  const title = !bq ? 'IWM сейчас недоступен' : bchg === null ? 'IWM: ' + OPEN_PENDING_HINT : `От открытия ${f.fmtPct(chg, 2)}, IWM ${f.fmtPct(bchg, 2)}`;
  return `<td class="num c-open">${f.fmtPrice(lq.o)}</td><td class="num c-close">${f.fmtPrice(lq.p)}<span class="sub2 ${f.cls(chg)}">${f.fmtPct(chg, 2)}</span></td>`
    + `<td class="num ${ex === null ? 'muted' : f.cls(ex)}" title="${f.esc(title)}">${f.fmtPct(ex, 2)}</td>`;
}
