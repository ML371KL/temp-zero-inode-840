// Блок «Бот: что дал каждый контур» — сводка живого счёта бота ib840 раздельно по основному правилу и контуру B.
// Числа считает бот (ib840 public-split → /var/lib/ib840-public/split.json): результат контура зависит от цены входа
// внутри дня, по дневным барам панель его не посчитает. Ночная сборка списка на VPS прикладывает сводку к списку
// (scripts/lib/botsplit.mjs), страница берёт её из ответа воркера /morning.
// Один модуль на сборку и страницу (как web/calendar.js): на страницу попадает только web/*, поэтому он лежит здесь и
// ничего не импортирует. Страница публичная — сводка проходит белый список: наружу идут только перечисленные здесь поля,
// только числа, даты и режим контура. Сумм счёта, тикеров и номеров в ней нет и появиться не может.

export const BOT_SPLIT_VERSION = 1;
export const BOT_SPLIT_MAX_AGE_DAYS = 10;      // сводка старше — бот её больше не пишет: блок не показывается
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const MODES = ['off', 'shadow', 'on'];
const EPS = 2e-5;                              // бот округляет доли до 1e-6; сверка сумм — с запасом на округление

const isInt = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
const isFrac = (v, max) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
const fracOrNull = (v, max) => v === null || isFrac(v, max);
const isDate = v => typeof v === 'string' && ISO_DATE.test(v) && !Number.isNaN(Date.parse(v));

// Группа сделок: число; на сделку — до комиссий (gross), комиссии (cost) и после комиссий (net), в долях суммы сделки;
// сумма долей после комиссий. Пустая группа — три средних равны null; сумма пустой группы может быть не нулём только у
// основного правила и итога (дни, когда хедж был, а сделок не было: loose = true).
function cleanGroup(g, loose = false) {
  if (!g || typeof g !== 'object' || !isInt(g.n, 1e5) || !fracOrNull(g.net, 1) || !isFrac(g.sum, 1e3)) return null;
  if (!fracOrNull(g.gross, 1) || !fracOrNull(g.cost, 0.1)) return null;
  if ((g.n === 0) !== (g.net === null) || (g.n === 0) !== (g.gross === null) || (g.n === 0) !== (g.cost === null)) return null;
  if (g.n === 0 ? !loose && g.sum !== 0 : Math.abs(g.sum - g.n * g.net) > EPS * (g.n + 1)) return null;
  if (g.n && (g.cost < -0.01 || Math.abs(g.gross - g.cost - g.net) > 3e-6)) return null;
  return { n: g.n, net: g.net, sum: g.sum, gross: g.gross, cost: g.cost };
}

// Мера живой проверки основного правила (бот ib840, public.py, блок check; задание 09.12.2026, Б4): накопленный перевес тройки к
// IWM по всем живым сделкам основного правила с первого живого дня — до издержек (gross) и после (net), число сделок с мерой (n),
// сделок без доходности IWM дня (noex) и ступени остановки бота [[сделок, порог после издержек]…]. Блока нет (бот до этой
// правки) — null; блок не того вида — undefined: отбрасывается только он (ревью #36, п. 7), сводка идёт без него — строка «Счёт бота»
// показывает запасной вид по основному правилу.
function cleanCheck(c) {
  if (c === undefined) return null;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return undefined;
  if (!isInt(c.n, 1e5) || !isInt(c.noex, 1e5) || !fracOrNull(c.gross, 1) || !fracOrNull(c.net, 1)) return undefined;
  if ((c.n === 0) !== (c.gross === null) || (c.n === 0) !== (c.net === null)) return undefined;
  if (c.n > 0 && c.net > c.gross + 3e-6) return undefined;          // издержки не отрицательны: после них не лучше, чем до
  if (!(c.n === 0 ? c.since === null : isDate(c.since))) return undefined;
  if (!Array.isArray(c.stages) || c.stages.length > 5) return undefined;
  const stages = [];
  for (const x of c.stages) {
    if (!Array.isArray(x) || x.length !== 2 || !isInt(x[0], 1e5) || x[0] < 1 || !isFrac(x[1], 0.05)) return undefined;
    if (stages.length && x[0] <= stages[stages.length - 1][0]) return undefined;
    stages.push([x[0], x[1]]);
  }
  return { since: c.since, n: c.n, noex: c.noex, gross: c.gross, net: c.net, stages };
}

// Сводка бота → объект только из известных полей, либо null (с причиной в why.text), если хоть одно поле не того вида
// или числа не сходятся между собой. Проверяется всё: частично верная сводка не показывается. Исключение — блок check: неверный
// отбрасывается один (причина — в why.check), остальная сводка показывается. Исключений не бросает.
export function cleanBotSplit(raw, why = {}) {
  const fail = text => { why.text = text; return null; };
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('не объект');
    if (raw.v !== BOT_SPLIT_VERSION) return fail('версия не ' + BOT_SPLIT_VERSION);
    if (raw.stage !== 'live') return fail('этап не live');
    if (typeof raw.built !== 'string' || !ISO_TIME.test(raw.built) || Number.isNaN(Date.parse(raw.built))) return fail('нет built');
    if (!isInt(raw.days, 1e4)) return fail('days');
    for (const k of ['since', 'upTo']) if (!(isDate(raw[k]) || (raw.days === 0 && raw[k] === null))) return fail(k);
    if (raw.days > 0 && raw.since > raw.upTo) return fail('since позже upTo');
    if (!isInt(raw.ruleScore, 4) || raw.ruleScore < 2) return fail('ruleScore');
    const main = cleanGroup(raw.main, true), total = cleanGroup(raw.total, true);
    if (!main || !isInt(raw.main.days, raw.days) || !fracOrNull(raw.main.stock, 1) || !fracOrNull(raw.main.hedge, 1)) return fail('main');
    if ((main.n === 0) !== (raw.main.stock === null) || (main.n === 0) !== (raw.main.hedge === null)) return fail('main');
    if (!total) return fail('total');
    const b = raw.b;
    if (!b || typeof b !== 'object' || Array.isArray(b) || !MODES.includes(b.mode) || typeof b.stopped !== 'boolean') return fail('b');
    for (const k of ['signals', 'would', 'orders', 'filled']) if (!isInt(b[k], 1e6)) return fail('b.' + k);
    if (b.filled > b.orders || b.would > b.signals) return fail('b: исполнено больше поставленного');
    if (!fracOrNull(b.slip, 0.2)) return fail('b.slip');
    if (!(b.delay === null || (typeof b.delay === 'number' && b.delay >= 0 && b.delay <= 3600))) return fail('b.delay');
    const rule = cleanGroup(b.rule), trial = cleanGroup(b.trial);
    if (!rule || !trial) return fail('b.rule / b.trial');
    if (total.n !== main.n + rule.n + trial.n) return fail('total.n не сумма групп');
    if (Math.abs(total.sum - (main.sum + rule.sum + trial.sum)) > EPS * (total.n + 3)) return fail('total.sum не сумма групп');
    let check;
    try { check = cleanCheck(raw.check); } catch { check = undefined; }
    if (check === undefined) why.check = 'блок check не того вида — отброшен';
    return {
      v: BOT_SPLIT_VERSION, built: new Date(raw.built).toISOString(), stage: 'live',
      since: raw.since ?? null, upTo: raw.upTo ?? null, days: raw.days, ruleScore: raw.ruleScore,
      main: { ...main, days: raw.main.days, stock: raw.main.stock, hedge: raw.main.hedge },
      b: { mode: b.mode, stopped: b.stopped, signals: b.signals, would: b.would, orders: b.orders, filled: b.filled,
        slip: b.slip, delay: b.delay, rule, trial },
      total,
      ...(check ? { check } : {}),
    };
  } catch (e) {
    return fail('сводка не разобрана: ' + (e?.message ?? e));
  }
}

// Не устарела ли сводка: бот пишет её каждый торговый день. Сводка «из будущего» (часы или порча) свежей не считается.
export function botSplitFresh(clean, nowMs) {
  if (!clean) return false;
  const age = nowMs - Date.parse(clean.built);
  return age <= BOT_SPLIT_MAX_AGE_DAYS * 86400e3 && age >= -86400e3;
}

// Из нескольких списков (страница, воркер) — самая свежая годная сводка либо null
export function pickBotSplit(lists, nowMs) {
  return (Array.isArray(lists) ? lists : []).map(m => cleanBotSplit(m?.bot)).filter(b => botSplitFresh(b, nowMs))
    .sort((a, b) => b.built.localeCompare(a.built))[0] ?? null;
}

// Строки блока: сделок, на сделку до комиссий, комиссии и после комиссий, итог в деньгах после комиссий. Строка без
// сделок несёт text — что написать вместо чисел. Итог в деньгах — sum × stake: «если в каждую
// сделку вложено по stake», как у живого счётчика панели; размеры позиций бота у контуров разные и сюда не входят.
export function botRows(bot, stake) {
  const money = g => (g.n || g.sum ? g.sum * stake : null);
  const nums = g => ({ n: g.n, gross: g.gross, cost: g.cost, net: g.net });
  const b = bot.b;
  const rows = [{
    key: 'main', label: 'Основное правило', ...nums(bot.main), money: money(bot.main),
    text: bot.main.n ? null : 'сделок пока нет',
    hint: 'Вход на аукционе открытия, выход на закрытии, шорт IWM на сумму покупок. После комиссий на сделку: результат акции'
      + (bot.main.n ? ` (${pct(bot.main.stock)})` : '') + ' плюс доля ноги хеджа того же дня'
      + (bot.main.n ? ` (${pct(bot.main.hedge)})` : ''),
  }];
  const idle = b.stopped ? 'остановлен живой проверкой'
    : b.mode === 'off' ? 'выключен'
    : b.mode === 'shadow' ? `в тени, заявок не ставит: сигналов ${b.signals}, к заявке ${b.would}`
    : b.trial.n ? `по правилу (скор от ${bot.ruleScore}) сделок пока нет`
    : 'сделок пока нет';
  rows.push({
    key: 'rule', label: 'Контур B', ...nums(b.rule), money: money(b.rule), text: b.rule.n ? null : idle,
    hint: `Вход в торговые часы по форме, принятой SEC днём, скор от ${bot.ruleScore}; покупка по цене продавца, выход на закрытии, без хеджа`,
  });
  if (b.trial.n) {
    rows.push({
      key: 'trial', label: 'Контур B · приёмка', ...nums(b.trial), money: money(b.trial), text: null,
      hint: `Сделки со скором ниже ${bot.ruleScore}: их пускали на время приёмки ради проверки механики, правило по ним не судят`,
    });
  }
  rows.push({
    key: 'total', label: 'Итого', ...nums(bot.total), money: money(bot.total),
    text: bot.total.n ? null : 'сделок пока нет', hint: 'Все сделки бота вместе',
  });
  return rows;
}

// Строка под таблицей: исполнение контура (когда он ставил заявки) и его нынешнее состояние, если при сделках в таблице
// контур сейчас не работает
export function botExecLine(bot) {
  const b = bot.b, parts = [];
  if (b.rule.n) {
    if (b.stopped) parts.push('сейчас остановлен живой проверкой');
    else if (b.mode === 'off') parts.push('сейчас выключен');
    else if (b.mode === 'shadow') parts.push('сейчас в тени, заявок не ставит');
  }
  if (b.orders) {
    parts.push(`исполнено заявок ${b.filled} из ${b.orders}`);
    if (b.slip !== null) parts.push(`исполнение к цене продавца ${pct(b.slip, 3)}`);
    if (b.delay !== null) parts.push(`от приёма формы до заявки — медиана ${Math.round(b.delay)} с`);
  }
  return parts.length ? 'Контур B: ' + parts.join(' · ') : '';
}

// Разметка блока. Форматтеры страницы (esc, cls, fmtDate, fmtPct, fmtMoney, sgnMoney, plural) и адрес руководства
// приходят снаружи: модуль не тянет web/charts.js на сервер, а самотест исполняет разметку без браузера.
export function botBlockHtml(bot, stake, f) {
  const head = '<div class="strip-head"><b>Бот: что дал каждый контур</b>'
    + (bot.days ? ` с ${f.esc(f.fmtDate(bot.since))} · по ${f.esc(f.fmtDate(bot.upTo))} · ${f.esc(f.plural(bot.days, 'живой день', 'живых дня', 'живых дней'))}` : ' · живых дней пока нет')
    + ` · факт счёта · <a href="${f.esc(f.guideUrl)}#бот-что-дал-каждый-контур" target="_blank" rel="noopener">как считается</a></div>`;
  const row = r => `<tr${r.key === 'total' ? ' class="sum"' : ''}><td class="lab" title="${f.esc(r.hint)}">${f.esc(r.label)}</td>`
    + (r.text !== null
      ? (r.money === null ? `<td class="note" colspan="5">${f.esc(r.text)}</td>`
        : `<td class="note" colspan="4">${f.esc(r.text)}</td><td class="${f.cls(r.money)}">${f.esc(f.sgnMoney(r.money))}</td>`)
      : `<td>${Number(r.n)}</td><td class="c-t ${f.cls(r.gross)}">${f.esc(f.fmtPct(r.gross, 2))}</td>`
        + `<td class="muted">${f.esc(costText(r.cost, f))}</td><td class="${f.cls(r.net)}">${f.esc(f.fmtPct(r.net, 2))}</td>`
        + `<td class="${f.cls(r.money)}">${f.esc(f.sgnMoney(r.money))}</td>`)
    + '</tr>';
  const exec = botExecLine(bot);
  const moneyHint = `Итог всех сделок строки после комиссий, если в каждую вложено по ${f.fmtMoney(stake)} — мера вклада, а не прибыль счёта: размер позиций бота у контуров разный и сюда не входит`;
  const costHint = 'Комиссии брокера на сделку в долях её суммы; у основного правила — акции и хедж вместе. Комиссия берётся с каждой акции, поэтому её доля выше у дешёвых бумаг';
  return head + '<table class="strip-t bot-t"><tr><th></th><th title="Закрытые сделки живого счёта">сделок</th>'
    + '<th class="c-t" title="Средний результат сделки по ценам исполнения, до комиссий брокера, в долях суммы сделки">до комиссий</th>'
    + `<th title="${f.esc(costHint)}">комиссии</th>`
    + '<th title="Средний результат сделки после комиссий, в долях суммы сделки">после комиссий</th>'
    + `<th title="${f.esc(moneyHint)}">на ${f.esc(f.fmtMoney(stake))} в сделке</th></tr>`
    + botRows(bot, stake).map(row).join('') + '</table>'
    + (exec ? `<div class="strip-empty">${f.esc(exec)}</div>` : '');
}

// Строка под «здоровьем сигнала» (задание 09.12.2026, Б4): счёт бота, которого «здоровье» не видит. «Здоровье» сглаживает весь
// основной список за полгода и обрезает сделки; здесь — факт тройки бота: перевес каждой сделки к IWM, среднее по всем живым сделкам
// без обрезки и сглаживания, и ступени, на которых бот останавливается сам. Бот без блока check — результат основного правила с
// ногой хеджа дня (как в блоке «Бот»). Сводки нет — пусто. Форматтеры (esc, cls, fmtDate, fmtPct, plural) — страницы.
export const BOT_CHECK_HINT = 'Перевес каждой сделки основного правила бота к IWM за день входа (открытие → закрытие, цены исполнения в аукционах — '
  + 'они же принты), среднее по всем живым сделкам с первого живого дня, без обрезки и сглаживания. После издержек — минус комиссии '
  + 'сделки. Стоп — правило выхода: бот останавливается до разбора, если среднее после издержек не выше порога после указанного числа сделок';
export function botCheckLine(bot, f) {
  const c = bot?.check;
  const n = (k, a, b, d) => f.esc(f.plural(k, a, b, d));
  const span = v => `<span class="${f.cls(v)}">${f.esc(f.fmtPct(v, 2))}</span>`;
  if (c?.n > 0) {
    const act = c.stages.filter(x => x[0] <= c.n), nxt = c.stages.find(x => x[0] > c.n);
    const stop = [];
    if (act.length) stop.push(`${pct(act[act.length - 1][1], 2)} и ниже`);
    if (nxt) stop.push(`после ${nxt[0]} сделок — ${pct(nxt[1], 2)} и ниже (ещё ${nxt[0] - c.n})`);
    return `<div class="h-bot" title="${f.esc(BOT_CHECK_HINT)}"><b>Счёт бота с ${f.esc(f.fmtDate(c.since))}</b> · ${n(c.n, 'сделка', 'сделки', 'сделок')}`
      + ` · к IWM до издержек ${span(c.gross)} · после издержек ${span(c.net)}`
      + (c.noex ? ` · ещё ${n(c.noex, 'сделка', 'сделки', 'сделок')} без доходности IWM дня — не в счёте` : '')
      + (stop.length ? ` · стоп бота: ${f.esc(stop.join('; '))}` : '') + '</div>';
  }
  const m = bot?.main;
  if (!c && m?.n > 0) {
    return `<div class="h-bot" title="${f.esc('Бот ещё без меры живой проверки в сводке: пока — результат сделки основного правила с ногой хеджа дня (как в блоке «Бот»), до и после комиссий')}">`
      + `<b>Счёт бота с ${f.esc(f.fmtDate(bot.since))}</b> · ${n(m.n, 'сделка', 'сделки', 'сделок')} · с хеджем до комиссий ${span(m.gross)} · после комиссий ${span(m.net)}</div>`;
  }
  return '';
}

// Комиссии — расход: показываются со знаком минус; меньше половины сотой процента — ноль без знака
function costText(cost, f) {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) return '—';
  return Math.abs(cost) < 5e-5 ? '0.00%' : f.fmtPct(-cost, 2);
}

function pct(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + (v * 100).toFixed(digits) + '%';
}
