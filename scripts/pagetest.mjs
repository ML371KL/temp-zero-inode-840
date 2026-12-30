// Самотесты страницы и воркера панели: деньги бота, живые цены, часы биржи. Быстрые и без сети; часы везде заданы явно —
// просроченный тест остановил бы ежедневную сборку. Отдельно: node scripts/pagetest.mjs; в общем прогоне — из selftest.mjs.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as F from '../web/fmt.js';
import * as B from '../web/botfeed.js';
import { surgeState, after, EPISODES } from '../web/surge.js';
import { breadth } from './lib/morning.mjs';
import * as L from '../web/live.js';
import * as Q from '../worker-panel/quotes.js';
import * as R from '../web/radar.js';
import { staleNote } from '../web/stale.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NB = '\u00a0', near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e, `${a} ≠ ${b}`);
const at = iso => Date.parse(iso);

// Книга из трёх дней: два малых, один полный с контуром B. Суммы подобраны так, что день = акции + хедж + контур B
const FEED = () => ({ v: 1, built: '2026-12-16T22:06:00Z', stage: 'live', cap: 1e5, stopped: false, bstop: false, hold: false, today: null, days: [
  { d: '2026-12-09', k: 0.15, r: 0.002, com: 0.0001, hedge: 0.001, iwm: -0.01, skip: [], tr: [{ t: 'AAA', in: 10, out: 10.2, ret: 0.02, ex: 0.03, w: 0.05, net: 0.001, b: 0, score: 3 }] },
  { d: '2026-12-10', k: 0.15, r: -0.004, com: 0.0001, hedge: 0.0005, iwm: -0.005, skip: [], tr: [{ t: 'BBB', in: 20, out: 18, ret: -0.1, ex: -0.095, w: 0.044, net: -0.0045, b: 0, score: 2 }] },
  { d: '2026-12-15', k: 1, r: 0.02, com: 0.0006, hedge: 0.015, iwm: -0.0172, skip: [{ t: 'ZZZ', why: 'k' }], tr: [
    { t: 'CCC', in: 5, out: 5, ret: 0, ex: 0.0172, w: 0.33, net: -0.0001, b: 0, score: 4 },
    { t: 'LMND', in: 36.43, out: 37.81, ret: 0.0378, ex: null, w: 0.135, net: 0.0051, b: 1, score: 4 }] }] });
// День 24.12.2026 в торгах: две бумаги, хедж, бумага контура B
const TODAY = () => ({ d: '2026-12-24', phase: 'opened', skip: [{ t: 'UTI', why: 'k' }], hedge: { t: 'IWM', w: 0.3, in: 250, out: null, sold: 0, com: 0.00001 }, pos: [
  { t: 'AAA', w: 0.2, in: 10, out: null, sold: 0, com: 0.00002, b: 0, score: 3, at: null },
  { t: 'BBB', w: 0.1, in: 20, out: null, sold: 0, com: 0.00001, b: 0, score: 2, at: null },
  { t: 'CCC', w: 0.05, in: 50, out: null, sold: 0, com: 0.00001, b: 1, score: 4, at: '2026-12-24T16:20:00Z' }] });

// Ответы Yahoo, записанные 24.12.2026 в 09:35–09:36 ET. v7 — [цена, время, открытие]; d1 — два последних дневных бара; m5 — пятиминутный график дня.
// Настоящие открытия: IWM 267,545, TSM 349,91, CRH 88,045; в v7 и в сегодняшнем дневном баре у них стоит вчерашнее
const REC = {
  IWM: {v7:[267.19,1798122898,265.82],m5:{p:267.3,t:1798122940,hi:267.57,lo:266.73,bars:[[1798122600,267.5450134277344],[1798122900,null],[1798122940,267.29998779296875]]},d1:[[1798036200,265.82000732421875],[1798122600,265.82000732421875]]},
  TSM: {v7:[350.325,1798122898,339.53],m5:{p:350.595,t:1798122938,hi:351.02,lo:349.635,bars:[[1798122600,349.9100036621094],[1798122900,null],[1798122938,350.5950012207031]]},d1:[[1798036200,339.5299987792969],[1798122600,339.5299987792969]]},
  CRH: {v7:[87.58,1798122881,87.1],m5:{p:87.58,t:1798122881,hi:88.045,lo:87.145,bars:[[1798122600,88.04499816894531],[1798122881,87.58000183105469]]},d1:[[1798036200,87.0999984741211],[1798122600,87.0999984741211]]},
  GLNG: {v7:[45.45,1798122897,45.865],m5:{p:45.54,t:1798122946,hi:46.12,lo:45.21,bars:[[1798122600,45.8650016784668],[1798122900,null],[1798122946,45.540000915527344]]},d1:[[1798036200,44.619998931884766],[1798122600,45.8650016784668]]},
  IESC: {v7:[180.3,1798122844,181.43],m5:{p:180.0,t:1798122946,hi:182.25,lo:180.0,bars:[[1798122600,181.42999267578125],[1798122900,null],[1798122946,180.0]]},d1:[[1798036200,174.5],[1798122600,181.42999267578125]]},
  FRME: {v7:[32.984,1798122884,33.0],m5:{p:32.984,t:1798122942,hi:33.245,lo:32.984,bars:[[1798122600,33.0],[1798122900,null],[1798122942,32.98400115966797]]},d1:[[1798036200,32.95000076293945],[1798122600,33.0]]},
  BPRE: {v7:[11.49,1798122607,11.49],m5:{p:11.49,t:1798122607,hi:11.49,lo:11.44,bars:[[1798122607,11.489999771118164]]},d1:[[1798036200,11.489999771118164],[1798122600,11.489999771118164]]},
  NNI: {v7:[113.605,1798122747,114.51],m5:{p:113.605,t:1798122747,hi:113.605,lo:113.605,bars:[[1798122747,113.6050033569336]]}}
};
export async function pageTests(ok, okAsync) {
  ok('страница, числа: запятая, настоящий минус, ноль без знака и цвета', () => {
    assert.equal(F.fmtPct(0.06431, 2), '+6,43%'); assert.equal(F.fmtPct(-0.0104, 1), '−1,0%');
    assert.equal(F.fmtPct(-0.00001, 2), '0,00%'); assert.equal(F.cls(-0.001, 2), ''); assert.equal(F.cls(-0.01, 2), 'neg');
    assert.equal(F.fmtUsd(6431.05), `+$6${NB}431`); assert.equal(F.fmtUsd(-0.4), '$0'); assert.equal(F.fmtPrice(1443.77), `1${NB}443,77`);
    assert.equal(F.fmtMoney(999960), `$1${NB}млн`); assert.equal(F.fmtMoney(2.48e6), `$2,48${NB}млн`); assert.equal(F.fmtMoney(1e8), `$100${NB}млн`); assert.equal(F.fmtMoney(1.05e7), `$10,5${NB}млн`);
    for (const f of [F.fmtPct, F.fmtNum, F.fmtUsd, F.fmtPrice, F.fmtMoney, F.fmtInt, F.fmtShare]) for (const v of [null, undefined, NaN, Infinity]) assert.equal(f(v), '—');
    assert.equal(F.plural(21, 'сделка', 'сделки', 'сделок'), `21${NB}сделка`); assert.equal(F.plural(12, 'сделка', 'сделки', 'сделок'), `12${NB}сделок`);
    assert.equal(F.esc('<a href="x">'), '&lt;a href=&quot;x&quot;&gt;');
  });
  ok('результат бота: итог равен сумме дней и слагаемых, просадка, перевес после издержек', () => {
    const f = B.cleanFeed(FEED()), t = B.totals(f);
    near(t.r, 0.018); near(t.stocks + t.hedge + t.b, t.r); near(t.b, 0.0051); assert.equal(t.n, 4); assert.equal(t.nB, 1);
    near(t.dd, -0.004); assert.equal(t.ddAt, '2026-12-10'); assert.equal(t.fullFrom, '2026-12-15'); assert.equal(t.upDays, 2);
    assert.equal(t.edge.n, 3, 'контур B в перевес к IWM не входит');
    near(t.edge.mean, (0.03 - 0.095 + 0.0172) / 3);
    near(t.edge.net, ((0.03 - (0.02 - 0.001 / 0.05)) + (-0.095 - (-0.1 + 0.0045 / 0.044)) + (0.0172 - 0.0001 / 0.33)) / 3, 1e-9);
  });
  ok('результат бота: сводка, где день не сходится с суммой строк, не показывается вовсе', () => {
    const bad = m => { const f = FEED(); m(f); return B.cleanFeed(f); };
    assert.equal(bad(f => { f.days[2].r = 0.03; }), null); assert.equal(bad(f => { f.v = 2; }), null); assert.equal(bad(f => { f.stage = 'paper'; }), null);
    assert.equal(bad(f => { f.days.reverse(); }), null); assert.equal(bad(f => { f.days[0].tr[0].net = null; }), null); assert.equal(bad(f => { f.built = 'x'; }), null); assert.equal(bad(f => { delete f.cap; }), null);
    assert.equal(bad(f => { f.today = { d: '2026-12-24', pos: [{ t: 'A' }] }; }), null);
    for (const x of [null, undefined, {}, [], 'x']) assert.equal(B.cleanFeed(x), null);
  });
  ok('позиции дня: вклад от цены исполнения, шорт IWM с обратным знаком, у контура B нет «к IWM»', () => {
    const f = B.cleanFeed({ ...FEED(), today: TODAY() }), px = { AAA: 10.5, BBB: 19, CCC: 51, IWM: 252.5 };
    const d = B.botDay(f, '2026-12-24', s => px[s] ?? null);
    assert.equal(d.live, true); near(d.iwm, 0.01); near(d.rows[0].chg, 0.05); near(d.rows[0].ex, 0.04); near(d.rows[0].val, 0.2 * 0.05 - 0.00002);
    near(d.rows[1].ex, -0.06); assert.equal(d.rows[2].ex, null); near(d.hedge, -0.3 * 0.01 - 0.00001);
    near(d.r, d.rows.reduce((a, r) => a + r.val, 0) + d.hedge); assert.equal(d.partial, false);
    // нет цены одной бумаги — у неё пусто, итог дня не показывается, остальное на месте
    const p = B.botDay(f, '2026-12-24', s => (s === 'BBB' ? null : px[s]));
    assert.equal(p.rows[1].val, null); assert.equal(p.r, null); assert.equal(p.partial, true); near(p.rows[0].ex, 0.04);
    // нет IWM — «к IWM» пусто, изменение бумаги видно
    const n = B.botDay(f, '2026-12-24', s => (s === 'IWM' ? null : px[s])); assert.equal(n.rows[0].ex, null); near(n.rows[0].chg, 0.05); assert.equal(n.r, null);
    // продано на закрытии: живая цена больше не участвует
    const T = TODAY(); T.pos.forEach((x, i) => { x.sold = 1; x.out = [10.2, 20, 50][i]; }); Object.assign(T.hedge, { sold: 1, out: 250 });
    const e = B.botDay(B.cleanFeed({ ...FEED(), today: T }), '2026-12-24', () => 999); near(e.rows[0].chg, 0.02); near(e.iwm, 0); near(e.r, 0.2 * 0.02 - 0.00005);
    // излишек хеджа выкуплен после открытия: половина по цене выкупа, половина по рынку
    const H = TODAY(); Object.assign(H.hedge, { sold: 0.5, out: 249 }); const h = B.botDay(B.cleanFeed({ ...FEED(), today: H }), '2026-12-24', s => px[s]);
    near(h.hedge, -0.3 * (0.5 * (249 / 250 - 1) + 0.5 * 0.01) - 0.00001); near(h.iwm, 0.01);
    // излишек выкуплен днём, остаток — на закрытии: доходность IWM дня — по цене закрытия (cl), как в книге, а не по средней цене выкупа
    const C = TODAY(); C.pos.forEach((x, i) => { x.sold = 1; x.out = [10.2, 20, 50][i]; }); Object.assign(C.hedge, { sold: 1, out: 248, cl: 246 }); const c = B.botDay(B.cleanFeed({ ...FEED(), today: C }), '2026-12-24');
    near(c.iwm, 246 / 250 - 1); near(c.hedge, 0.3 * (1 - 248 / 250) - 0.00001);
    // хеджа нет — «к IWM» по рынку; у контура B его нет и тогда
    const N = B.botDay(B.cleanFeed({ ...FEED(), today: { ...TODAY(), hedge: null } }), '2026-12-24', s => px[s], 0.01); near(N.rows[0].ex, 0.04); assert.equal(N.rows[2].ex, null); near(N.r, N.rows.reduce((a, r) => a + r.val, 0));
    // «хеджа не было» и «нет цены IWM» — разные вещи; у строки бота есть причина прочерка
    assert.equal(N.hedged, false); assert.equal(n.hedged, true); assert.equal(n.hedge, null); assert.equal(n.rows[0].why, 'нет свежей цены IWM'); assert.equal(p.rows[1].why, 'нет свежей цены этой бумаги'); assert.equal(d.rows[0].why, null);
    // день из книги важнее текущего файла; чужого дня нет
    assert.equal(B.botDay(f, '2026-12-15').live, false); near(B.botDay(f, '2026-12-15').r, 0.02); assert.equal(B.botDay(f, '2026-12-11'), null);
  });
  ok('часы биржи: короткий день, лето и зима, праздник, соседние дни', () => {
    const s = L.session('2026-12-24', at('2026-12-24T15:00:00Z'));
    assert.equal(s.phase, 'open'); assert.equal(s.short, true); assert.equal(s.left, 180); assert.equal(new Date(s.closeAt).toISOString(), '2026-12-24T18:00:00.000Z');
    assert.equal(L.session('2026-12-24', at('2026-12-24T14:29:59Z')).phase, 'before'); assert.equal(L.session('2026-12-24', at('2026-12-24T18:00:00Z')).phase, 'after');
    assert.equal(L.session('2026-12-24', at('2026-12-25T06:00:00Z')).phase, 'past'); assert.equal(L.session('2026-12-25', at('2026-12-25T15:00:00Z')).phase, 'closed');
    assert.equal(new Date(L.session('2027-07-06', 0).openAt).toISOString(), '2027-07-06T13:30:00.000Z'); assert.equal(new Date(L.session('2026-12-28', 0).openAt).toISOString(), '2026-12-28T14:30:00.000Z');
    assert.equal(new Date(L.nyMoment('2027-03-15', 570)).toISOString(), '2027-03-15T13:30:00.000Z', 'первый торговый день летнего времени');
  });
  ok('живые цены: состояние торгов источника не важно, чужой день и цена до открытия не годятся', () => {
    const D = '2026-12-24', t = at('2026-12-24T15:00:00Z') / 1000;
    // запасной путь отдаёт st: null, вечером st меняется на «закрыто» — раньше страница от этого прятала все живые столбцы
    for (const st of [null, 'REGULAR', 'POST', 'POSTPOST', 'CLOSED']) assert.ok(L.pickQuotes({ src: 'quote', quotes: { A: { p: 5, t, st, o: 4 } } }, D).A, String(st));
    assert.deepEqual(L.pickQuotes({ day: D, quotes: { A: { p: 5, t: t - 86400, o: 4 }, B: { p: 5, t: at('2026-12-24T14:00:00Z') / 1000, o: 4 }, C: { p: 0, t }, D: null } }, D), {});
    // открытие берётся только с воркера панели (ответ с полем day)
    const q = { A: { p: 5, t, o: 4 } };
    assert.equal(L.pickQuotes({ src: 'quote', quotes: q }, D).A.o, null); assert.equal(L.pickQuotes({ src: 'chart', quotes: q }, D).A.o, null, 'прежний воркер берёт его из дневного бара'); assert.equal(L.pickQuotes({ src: 'quote', day: D, quotes: q }, D).A.o, 4);
  });
  ok('иностранные в плане бота: негодный свод не показывается и деньги бота не трогает', () => {
    const X = () => ({ from: '2026-11-19', upTo: '2026-12-24', n: 25, ev: 3, in: 2, out: 1, inUsd: 30, outUsd: -20, usd: 50, lo: -10, hi: 90, miss: ['2026-12-28'], rows: [{ d: '2026-12-17', in: [['BRSL', 10], ['TEN', 20]], out: [['MTDR', -20]], usd: 50 }] });
    assert.ok(B.cleanFpi(X())); for (const m of [x => { x.usd = 51; }, x => { x.lo = null; }, x => { x.rows[0].in = [['A']]; }, x => { delete x.miss; }]) { const x = X(); m(x); assert.equal(B.cleanFpi(x), null); }
    assert.equal(B.cleanFpi(undefined), null); assert.ok(B.cleanFeed({ ...FEED(), fpi: 'мусор' }));
    assert.ok(Q.checkFeed(JSON.stringify({ ...FEED(), fpi: X() })).ok, 'воркер пропускает поле fpi');
  });
  ok('теневые варианты: негодный свод не показывается, воркер поле пропускает', () => {
    const X = () => ({ rows: [{ k: 'K8_f1/8', K: 8, f: 0.125, from: '2026-11-16', upTo: '2026-12-24', n: 28, tr: 151, usd: 271.6, base: 6469.33, lo: -11858, hi: -1175 }] });
    assert.equal(B.cleanShadow(X()).length, 1); assert.equal(B.cleanShadow({ rows: [] }), null); assert.equal(B.cleanShadow(null), null); const y = X(); y.rows[0].lo = null; assert.equal(B.cleanShadow(y), null);
    assert.ok(Q.checkFeed(JSON.stringify({ ...FEED(), shadow: X() })).ok);
  });
  ok('всплеск покупок: обычно, порог прошёл неполный месяц, полный месяц, год после; порог страницы — тот же, что у сборки', () => {
    // 48 месяцев от 2022-01: b ходит 90…110, последний месяц подставляется
    const run = (last, partial, tail = 0) => { const c = new Map(); let y = 2022, m = 1; for (let i = 0; i < 48 + tail; i++) { c.set(`${y}-${String(m).padStart(2, '0')}`, i === 47 ? last : 90 + (i * i * 7) % 23); if (++m > 12) { m = 1; y++; } } const ks = [...c.keys()]; return breadth(c, { partialFrom: partial ? ks.at(-1) : null }); };
    const none = surgeState(run(100, false)); assert.equal(none.kind, 'none');
    const forming = surgeState(run(200, true)); assert.equal(forming.kind, 'forming'); assert.equal(forming.m, '2025-12'); assert.ok(forming.z >= 2);
    const on = surgeState(run(200, false)); assert.equal(on.kind, 'on'); assert.equal(on.m, '2025-12');
    const after = surgeState(run(200, false, 6)); assert.equal(after.kind, 'after'); assert.ok(after.left > 0 && after.left < 12);
    assert.equal(surgeState(run(200, false, 16)).kind, 'none', 'через год окно закрывается'); assert.equal(surgeState(null), null); assert.equal(surgeState({ z: 1, history: [] }), null);
    // need — наименьшее число, при котором сборка говорит «всплеск»
    const base = forming.b3 - 200, at = n => run(n - base, false).surge; assert.equal(at(forming.need), true); assert.equal(at(forming.need - 1), false);
  });
  ok('всплеск: сила к пяти годам, случаи по глубине падения, уровень рынка', () => {
    const H = (last, old) => ({ asOf: '2026-12', z: 2.3, surge: true, thr: 2, history: Array.from({ length: 60 }, (_, i) => ({ m: `${2022 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}`, b: 1, b3: i === 59 ? last : (i < 24 ? old : 700) + (i * i * 7) % 23, z: 0 })) });
    assert.equal(surgeState(H(900, 1000)).weak, true, 'прежде бывало и больше'); assert.equal(surgeState(H(1500, 700)).weak, false);
    // сила — по всем месяцам всплеска: сильный первый месяц не даёт слабому второму переименовать всплеск; месяц без пяти лет истории не в счёт
    const Z = (hot, b3) => { const x = H(b3, 1000); x.history.forEach((y, i) => { if (hot[i]) { y.b3 = hot[i]; y.z = 2.1; } }); return surgeState(x); };
    assert.equal(Z({ 58: 1600 }, 900).weak, false); assert.equal(Z({ 58: 900 }, 900).weak, true); assert.equal(Z({ 47: 900, 53: 900 }, 900).weak, true);
    assert.deepEqual([after(true).n, after(true).up, after(false).n, after(false).up], [7, 7, 5, 3]); near(after(true).mean, 0.3533, 1e-3); near(after(false).mean, 0.0954, 1e-3); assert.equal(EPISODES.length, 12);
    const Y = (c, p) => ({ chart: { result: [{ meta: { regularMarketPrice: p, regularMarketTime: 5 }, indicators: { quote: [{ close: c }] } }] } }), C = Array(249).fill(100);
    near(Q.drawdown(Y([...C, 200, null], 190)).dd, -0.05); near(Q.drawdown(Y([1000, ...C, ...C, 200], 190)).dd, -0.05, 1e-9); assert.equal(Q.drawdown(Y([...C, 200], 210)).dd, 0); assert.equal(Q.drawdown(Y([200], 190)), null); assert.equal(Q.drawdown(null), null);
  });
  ok('всплеск: год от первого месяца, уровень — последний полный месяц, просадка — на конец месяца', () => {
    const f = tail => { const c = new Map(); let y = 2022, m = 1; for (let i = 0; i < 48 + tail.length; i++) { c.set(`${y}-${String(m).padStart(2, '0')}`, i < 47 ? 90 + (i * i * 7) % 23 : i === 47 ? 200 : tail[i - 48]); if (++m > 12) { m = 1; y++; } } return surgeState(breadth(c, { partialFrom: [...c.keys()].at(-1) })); };
    const jan = f([170, 2]); assert.deepEqual([jan.kind, jan.start, jan.m], ['on', '2025-12', '2026-01'], 'два месяца подряд — один всплеск');
    const rest = n => [170, ...Array(n).fill(100), 2], y1 = f(rest(5)); assert.deepEqual([y1.kind, y1.start, y1.m, y1.at, y1.left], ['after', '2025-12', '2026-02', '2026-06', 6]);
    assert.equal(f(rest(10)).left, 1); assert.equal(f(rest(11)).kind, 'none', 'нуля месяцев не бывает');
    // перерыв до полугода — тот же всплеск, больше — новый со своим годом: обвал через полгода с лишним после слабого всплеска не достаётся слабому. Порог держат 12.2025–02.2026
    const again = n => f([...Array(n).fill(100), 900, 2]); assert.deepEqual([again(7).kind, again(7).start, again(7).m], ['on', '2025-12', '2026-08']); assert.deepEqual([again(8).kind, again(8).start, again(8).m], ['on', '2026-09', '2026-09']);
    const late = f([...Array(8).fill(100), 900, ...Array(6).fill(100), 2]); assert.deepEqual([late.kind, late.start], ['after', '2026-09']); assert.ok(late.left > 0);
    const none = f(rest(12)); assert.equal(none.at, '2027-01'); assert.ok(none.z > -2, 'неполный месяц — не уровень');
    const day = i => Date.UTC(2025, 11, 1, 21) / 1000 + i * 86400, body = { chart: { result: [{ meta: { regularMarketPrice: 80, regularMarketTime: day(399) }, timestamp: Array.from({ length: 400 }, (_, i) => day(i)), indicators: { quote: [{ close: Array.from({ length: 400 }, (_, i) => (i < 396 ? 100 : 80)) }] } }] } };
    const d = Q.drawdown(body); near(d.dd, -0.2); assert.equal(d.ends['2026-12'], 0); near(d.ends['2027-01'], -0.2);
  });
  ok('живые цены: подтверждённое открытие не теряется и не меняется, цена не откатывается назад', () => {
    const D = '2026-12-24';
    let m = L.mergeDay(null, D, { A: { p: 5, t: 100, o: 4 }, IWM: { p: 250, t: 100, o: null } });
    assert.equal(L.liveRow(m, 'A').why, 'ждём открытие IWM'); near(L.liveRow(m, 'A').chg, 0.25);
    m = L.mergeDay(m, D, { A: { p: 4.9, t: 90, o: null }, IWM: { p: 251, t: 110, o: 250 } });
    assert.equal(m.o.A, 4); assert.equal(m.q.A.p, 5, 'ответ старше прежнего цену не меняет');
    near(L.liveRow(m, 'A').ex, 0.25 - 0.004); near(L.liveRow(m, 'A', { open: 251 }).ex, 0.25, 1e-9);
    assert.equal(L.liveRow(m, 'B').why, 'сделок сегодня ещё не видно'); assert.equal(L.liveRow(L.mergeDay(m, D, { B: { p: 1, t: 1, o: null } }), 'B').why, 'ждём цену открытия');
    assert.deepEqual(L.restoreDay(JSON.stringify(m), D), { day: D, at: 0, o: { A: 4, IWM: 250 }, q: {} }); assert.equal(L.restoreDay(JSON.stringify(m), '2026-12-28'), null); assert.equal(L.restoreDay('x', D), null);
    assert.deepEqual(L.mergeDay(m, '2026-12-28', {}), { day: '2026-12-28', at: 0, o: {}, q: {} });
  });
  ok('живые цены: ответ воркера из запаса (stale) свежим не считается, время цен — момент ответа источника', () => {
    const D = '2026-12-24', t0 = at('2026-12-24T15:30:00Z'), q = { A: { p: 5, t: t0 / 1000 - 2, o: 4 }, IWM: { p: 250, t: t0 / 1000 - 2, o: 249 } };
    const a = L.takeAnswer(null, D, { at: t0 / 1000, day: D, src: 'quote', quotes: q }, t0); assert.equal(a.fresh, true); assert.equal(a.mem.at, t0);
    const b = L.takeAnswer(a.mem, D, { at: t0 / 1000, day: D, src: 'quote', quotes: q, stale: true }, t0 + 25 * 60000);
    assert.equal(b.fresh, false); assert.equal(b.mem.at, t0, 'цены по-прежнему от 10:30, а не от 10:55');
    assert.equal(L.takeAnswer(null, D, { quotes: q }, t0).mem.at, 0, 'ответ без at времени не обещает');
  });
  ok('живые цены: источник перестал отвечать по IWM — «к IWM» и цена гаснут, а не считаются по старой цене', () => {
    const D = '2026-12-24', t0 = at('2026-12-24T15:30:00Z'), one = (ms, x) => ({ at: ms / 1000, day: D, src: 'chart', quotes: Object.fromEntries(Object.entries(x).map(([s, p]) => [s, { p, t: ms / 1000 - 1, o: 100 }])) });
    let m = L.takeAnswer(null, D, one(t0, { A: 101, IWM: 100.2 }), t0).mem; near(L.liveRow(m, 'A').ex, 0.008);
    m = L.takeAnswer(m, D, one(t0 + 120000, { A: 99 }), t0 + 120000).mem; near(L.liveRow(m, 'A').ex, -0.012, 1e-9);
    m = L.takeAnswer(m, D, one(t0 + 200000, { A: 99 }), t0 + 200000).mem;
    const r = L.liveRow(m, 'A'); assert.equal(r.ex, null); assert.equal(r.why, 'нет свежей цены IWM'); near(r.chg, -0.01); assert.equal(L.pxNow(m, 'IWM'), null); assert.equal(L.iwmChange(m), null);
    m = L.takeAnswer(m, D, one(t0 + 220000, { A: 99, IWM: 98.5 }), t0 + 220000).mem; near(L.liveRow(m, 'A').ex, 0.005);
  });
  ok('живые цены: у запасного источника та же сделка на секунду раньше — цена не гаснет', () => {
    const D = '2026-12-24', t0 = at('2026-12-24T15:30:00Z'), one = (ms, t) => ({ at: ms / 1000, day: D, src: 'chart', quotes: { A: { p: 5, t, o: 4 }, IWM: { p: 250, t: ms / 1000, o: 249 } } });
    let m = L.takeAnswer(null, D, one(t0, t0 / 1000 - 60), t0).mem;
    for (let i = 1; i <= 15; i++) m = L.takeAnswer(m, D, one(t0 + i * 20000, t0 / 1000 - 61), t0 + i * 20000).mem;
    assert.equal(L.pxNow(m, 'A'), 5); assert.equal(m.q.A.t, t0 / 1000 - 60);
  });
  ok('живые цены: источник отвечает, а котировки застыли — время цен стоит на последней сделке IWM', () => {
    const D = '2026-12-24', t0 = at('2026-12-24T15:30:00Z'), body = (ms, t) => ({ at: ms / 1000, day: D, src: 'quote', quotes: { A: { p: 101, t: t / 1000, o: 100 }, IWM: { p: 100, t: t / 1000, o: 100 } } });
    const a = L.takeAnswer(null, D, body(t0, t0 - 5000), t0); assert.equal(a.fresh, true); assert.equal(a.mem.at, t0);
    const b = L.takeAnswer(a.mem, D, body(t0 + 2400000, t0 - 5000), t0 + 2400000); assert.equal(b.fresh, false, 'в 11:10 отдана сделка 10:29:55'); assert.equal(b.mem.at, t0);
    const c = L.takeAnswer(null, D, body(t0 + 2400000, t0 - 5000), t0 + 2400000); assert.equal(c.mem.at, t0 - 5000, 'страницу открыли уже при застывшем источнике');
    const e = at('2026-12-24T18:00:00Z'), f = L.takeAnswer(null, D, body(e + 3600000, e), e + 3600000); assert.equal(f.fresh, true, 'после закрытия последняя сделка и должна быть в 13:00'); assert.equal(f.mem.at, e + 3600000);
  });
  ok('живые цены: вечером неполный ответ окончательную цену не гасит', () => {
    const D = '2026-12-24', body = (ms, t, x) => ({ at: ms / 1000, day: D, src: 'quote', quotes: Object.fromEntries(Object.entries(x).map(([s, p]) => [s, { p, t: t / 1000, o: 100 }])) });
    // день короткий, закрытие в 13:00: дальше опрос раз в 5 минут, и в одном из ответов нет IWM
    const c = at('2026-12-24T18:00:00Z'), e = L.takeAnswer(null, D, body(c + 180000, c, { A: 102, IWM: 100.4 }), c + 180000); assert.equal(e.fresh, true); near(L.liveRow(e.mem, 'A').ex, 0.016);
    const f = L.takeAnswer(e.mem, D, body(c + 1800000, c, { A: 102 }), c + 1800000); near(L.liveRow(f.mem, 'A').ex, 0.016, 1e-9); assert.equal(L.pxNow(f.mem, 'IWM'), 100.4);
  });
  ok('живые цены: с запасного пути берутся только цены, открытие — ни в 09:31, ни вечером; последнее слово за воркером панели', () => {
    const D = '2026-12-24', body = (ms, o, x = {}) => ({ at: ms / 1000, src: 'chart', quotes: { TSM: { p: 350.6, t: ms / 1000 - 5, o } }, ...x });
    let m = null; for (const t of ['14:31:30', '14:46:00', '17:59:00']) { const ms = at(`${D}T${t}Z`); m = L.takeAnswer(m, D, body(ms, 339.53), ms).mem; assert.equal(m.o.TSM, undefined, t); assert.equal(L.liveRow(m, 'TSM').why, 'ждём цену открытия'); }
    const ms = at(`${D}T17:59:20Z`); m = L.takeAnswer({ ...m, o: { TSM: 339.53 } }, D, body(ms, 349.91, { day: D }), ms).mem; assert.equal(m.o.TSM, 349.91);
    assert.equal(L.takeAnswer(m, D, body(ms + 20000, null, { day: D }), ms + 20000).mem.o.TSM, 349.91, 'пустой ответ открытие не стирает');
  });
  ok('сводка бота: читатель встал — видно по built, ночь и выходные тревоги не дают', () => {
    const L8 = (b, n) => L.feedLate(b, at(n));
    assert.equal(L8('2026-12-24T14:35:40Z', '2026-12-24T15:00:00Z'), false); assert.equal(L8('2026-12-24T14:35:40Z', '2026-12-24T15:30:00Z'), true, 'в торги старше 45 минут');
    assert.equal(L8('2026-12-25T02:06:40Z', '2026-12-25T13:00:00Z'), false, 'утро до первого запуска: последний — вчера в 21:06'); assert.equal(L8('2026-12-24T14:35:40Z', '2026-12-28T16:00:00Z'), true);
    assert.equal(L8('2026-12-26T02:06:40Z', '2026-12-27T18:00:00Z'), false, 'воскресенье: последний запуск — в пятницу'); assert.equal(L8('2026-12-24T23:06:40Z', '2026-12-25T01:30:00Z'), false); assert.equal(L8('2026-12-24T22:06:40Z', '2026-12-25T01:30:00Z'), true, 'запуск в 18:06 пропущен');
    assert.equal(L8('2027-07-06T13:00:40Z', '2027-07-06T13:20:00Z'), false, 'летнее время'); assert.equal(L8('x', '2026-12-24T15:00:00Z'), true);
  });

  ok('радар: подписи не налезают друг на друга и на точки ни при каком числе бумаг, до 12 подписаны почти все', () => {
    let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647, hit = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
    let all = 0, named = 0;
    for (const size of [300, 270]) for (const live of [false, true]) for (let n = 1; n <= 40; n++) for (let k = 0; k < 12; k++) {
      const pts = Array.from({ length: n }, (_, i) => ({ t: 'ABCDE'.slice(0, 1 + Math.floor(rnd() * 4.99)) + (i % 10), r: live ? 0.55 + (rnd() - 0.5) * 0.4 : [0.66, 0.46, 0.27][Math.floor(rnd() * rnd() * 3)] }));
      const L2 = R.layout(pts, size), box = L2.filter(p => p.side).map(p => R.labelBox(p, p.side));
      assert.equal(L2.length, n); L2.forEach((p, i) => { assert.equal(p.t, pts[i].t); near(Math.hypot(p.x - size / 2, p.y - size / 2), pts[i].r * size / 2, 1e-6); });
      for (let i = 0; i < box.length; i++) for (let j = 0; j < i; j++) assert.ok(!hit(box[i], box[j]), `подписи, бумаг ${n}`);
      if (n <= 12) { all += n; named += box.length; }
    }
    assert.ok(named / all > 0.97, `подписано ${(named / all * 100).toFixed(1)}%`); assert.deepEqual(R.layout([], 300), []);
  });

  // ---------- воркер панели: подставной Yahoo ----------
  const OPEN = at('2026-12-11T14:30:00Z') / 1000;
  const chart = (p, t, bars) => ({ chart: { result: [{ meta: { regularMarketPrice: p, regularMarketTime: t }, timestamp: bars.map(b => b[0]), indicators: { quote: [{ open: bars.map(b => b[1]) }] } }] } });
  const m5 = x => ({ chart: { result: [{ meta: { regularMarketPrice: x.p, regularMarketTime: x.t, regularMarketDayHigh: x.hi, regularMarketDayLow: x.lo }, timestamp: x.bars.map(b => b[0]), indicators: { quote: [{ open: x.bars.map(b => b[1]) }] } }] } });
  ok('открытие дня — первый пятиминутный бар; «живой» бар с последней сделкой открытием не считается', () => {
    const o = s => Q.fromChart(m5(REC[s].m5)).o, true_ = { IWM: 267.545, TSM: 349.91, CRH: 88.045, GLNG: 45.865, IESC: 181.43, FRME: 33 };
    for (const [s, v] of Object.entries(true_)) near(o(s), v, 1e-4);
    for (const s of ['IWM', 'TSM', 'CRH']) { near(REC[s].d1[1][1], REC[s].d1[0][1], 1e-9); assert.ok(Math.abs(REC[s].d1[1][1] / o(s) - 1) > 0.005, `${s}: дневной бар через пять минут после открытия — вчерашний`); }
    assert.equal(o('BPRE'), null, 'единственный бар 09:30:07 — 11,49, а аукцион прошёл по 11,45: в дне были и другие цены'); assert.equal(o('NNI'), 113.605, 'все сделки дня по одной цене: она и есть открытие');
    // первая сделка поздно: пустые бары пропускаются, берётся первый настоящий; вчерашний день и время до 09:30 не годятся
    const T = REC.IWM.m5.bars[0][0], x = (bars, more = {}) => Q.fromChart(m5({ p: 20, t: T + 1500, hi: 21, lo: 19, bars, ...more })).o;
    assert.equal(x([[T, null], [T + 300, null], [T + 600, 19.5], [T + 1500 - 7, 20]]), 19.5); assert.equal(x([[T - 86400, 18]]), null); assert.equal(x([[T - 300, 18]]), null); assert.equal(x([]), null);
    assert.equal(x([[T - 86400 + 7, 20]], { hi: 20, lo: 20 }), null); assert.equal(Q.fromChart({}), null); assert.equal(Q.fromChart(m5({ p: 0, t: T, bars: [] })), null);
    assert.deepEqual(Q.parseSymbols('brk.b, IWM,IWM,<x>,', 50), ['BRK-B', 'IWM']);
  });
  await okAsync('воркер панели на записи 24.12.2026: открытия настоящие, дневной график не спрашивается, открытие v7 не участвует', async () => {
    const worker = (await import(pathToFileURL(join(ROOT, 'worker-panel', 'index.js')).href)).default, realCaches = globalThis.caches, realFetch = globalThis.fetch, realNow = Date.now, mem = new Map(), asked = [];
    globalThis.caches = { default: { match: async k => (mem.has(k) ? new Response(mem.get(k)) : undefined), put: async (k, r) => { mem.set(k, await r.text()); } } }; Date.now = () => at('2026-12-24T14:36:00Z');
    globalThis.fetch = async u => { u = String(u); if (u.startsWith('https://fc.yahoo.com')) return new Response('', { status: 404, headers: { 'set-cookie': 'A3=c' } }); if (u.includes('getcrumb')) return new Response('crumb');
      if (u.includes('/v7/')) return new Response(JSON.stringify({ quoteResponse: { result: Object.entries(REC).map(([symbol, { v7: [p, t, o] }]) => ({ symbol, regularMarketPrice: p, regularMarketTime: t, regularMarketOpen: o })) } }));
      asked.push(u); const x = REC[/chart\/([^?]+)/.exec(u)[1]]; return x.dead ? new Response('', { status: 500 }) : new Response(JSON.stringify(m5(x.m5))); };
    try {
      const wait = [], r = await (await worker.fetch(new Request('https://x.dev/live?symbols=' + Object.keys(REC)), {}, { waitUntil: p => wait.push(p) })).json(); await Promise.all(wait);
      near(r.quotes.TSM.o, 349.91, 1e-4); near(r.quotes.IWM.o, 267.545, 1e-4); near(r.quotes.CRH.o, 88.045, 1e-4); assert.equal(r.quotes.BPRE.o, null); assert.equal(asked.length, 8); assert.ok(asked.every(u => u.endsWith('?interval=5m&range=1d')), asked[0]);
      // то же на странице: TSM к IWM — около нуля, а не +2,6% от вчерашнего открытия
      const m = L.takeAnswer(null, '2026-12-24', r, Date.now()).mem; near(L.liveRow(m, 'TSM').ex, 350.325 / 349.91 - 267.19 / 267.545, 1e-5); assert.equal(L.liveRow(m, 'BPRE').why, 'ждём цену открытия');
      // после 10:00 и после 11:00 каждое открытие спрашивается ещё раз — к этому времени в баре стоит цена аукциона, — дальше берётся из памяти
      const call = async hm => { Date.now = () => at(`2026-12-24T${hm}Z`); for (const k of [...mem.keys()]) if (k.includes('/live/')) mem.delete(k); asked.length = 0; const w = [], b = await (await worker.fetch(new Request('https://x.dev/live?symbols=CRH,IWM'), {}, { waitUntil: p => w.push(p) })).json(); await Promise.all(w); return [asked.length, b.quotes.CRH.o]; };
      const real = REC.CRH.m5; assert.deepEqual(await call('14:59:30'), [0, real.bars[0][1]]);
      try {
        REC.CRH.m5 = { ...real, bars: [[real.bars[0][0], 87.96], real.bars[1]] };
        REC.CRH.dead = REC.IWM.dead = true; assert.deepEqual(await call('15:00:10'), [2, real.bars[0][1]], 'графики молчат — известное открытие не пропадает');
        REC.CRH.dead = REC.IWM.dead = false; assert.deepEqual(await call('15:00:40'), [2, 87.96]); assert.deepEqual(await call('15:59:30'), [0, 87.96]);
        REC.CRH.m5 = { ...real, bars: [[real.bars[0][0], 87.9], real.bars[1]] }; assert.deepEqual(await call('16:00:10'), [2, 87.9], 'поздний аукцион: поправка после 10:00'); assert.deepEqual(await call('17:30:00'), [0, 87.9]);
      } finally { REC.CRH.m5 = real; }
    } finally { globalThis.caches = realCaches; globalThis.fetch = realFetch; Date.now = realNow; }
  });
  await okAsync('воркер панели: пустое открытие не запоминается, отказ v7 и одной бумаги не гасит остальное', async () => {
    const worker = (await import(pathToFileURL(join(ROOT, 'worker-panel', 'index.js')).href)).default;
    const realCaches = globalThis.caches, realFetch = globalThis.fetch, realNow = Date.now, mem = new Map();
    let clock = (OPEN + 20) * 1000, bar = false, v7 = 200, dead = new Set(), calls = { v7: 0, chart: 0 };
    // кэш узла со сроком жизни — по подставным часам
    globalThis.caches = { default: { match: async k => { const x = mem.get(k); return x && x.till > clock ? new Response(x.body) : undefined; },
      put: async (k, r) => { mem.set(k, { body: await r.text(), till: clock + Number(/max-age=(\d+)/.exec(r.headers.get('Cache-Control'))[1]) * 1000 }); } } };
    Date.now = () => clock;
    const px = { AAA: [7.2, 6.5, 6.97], IWM: [264.5, 269.73, 263.87], CCC: [50, 49, 49.5] };
    globalThis.fetch = async u => {
      u = String(u); const t = clock / 1000;
      if (u.startsWith('https://fc.yahoo.com')) return new Response('', { status: 404, headers: { 'set-cookie': 'A3=c; Path=/' } });
      if (u.includes('getcrumb')) return new Response('crumb');
      if (u.includes('/v7/')) { calls.v7++; return v7 !== 200 ? new Response('', { status: v7 }) : new Response(JSON.stringify({ quoteResponse: { result: Object.entries(px).map(([symbol, [p, o]]) => ({ symbol, regularMarketPrice: p, regularMarketTime: t, regularMarketOpen: o, marketState: 'REGULAR' })) } })); }
      const s = /chart\/([^?]+)/.exec(u)[1]; calls.chart++;
      if (dead.has(s)) return new Response('', { status: 500 });
      return new Response(JSON.stringify(chart(px[s][0], t, [[OPEN - 86400, px[s][1]], ...(bar ? [[OPEN, px[s][2]]] : [])])));
    };
    const ask = async (path, init) => { const wait = []; const r = await worker.fetch(new Request('https://x.dev' + path, init), env, { waitUntil: p => wait.push(p) }); const body = await r.json(); await Promise.all(wait); return { status: r.status, body, cache: r.headers.get('X-Cache') }; };
    const objs = new Map(), env = { FEED_TOKEN: 'tok', PAGE_PASSWORD: 'pw', STORE: { get: async k => (objs.has(k) ? { text: async () => objs.get(k).text } : null), head: async k => (objs.has(k) ? { customMetadata: objs.get(k).meta } : null), put: async (k, text, o) => { objs.set(k, { text, meta: o.customMetadata }); } } };
    try {
      const U = '/live?symbols=AAA,IWM,CCC';
      let r = await ask(U); assert.equal(r.body.day, '2026-12-11'); assert.equal(r.body.quotes.AAA.p, 7.2); assert.equal(r.body.quotes.AAA.o, null, 'v7 отдаёт вчерашние 6,50 — это не открытие');
      assert.equal((await ask(U)).cache, 'hit');
      // через 20 секунд бар появился — открытие видно сразу, а не через пять минут; бумага без графика остальных не держит
      clock += 20000; bar = true; dead.add('CCC'); r = await ask(U); assert.equal(r.body.quotes.AAA.o, 6.97); assert.equal(r.body.quotes.IWM.o, 263.87); assert.equal(r.body.quotes.CCC.o, null); assert.equal(r.body.quotes.CCC.p, 50);
      // подтверждённые больше не спрашиваются, другой набор бумаг пользуется той же памятью
      clock += 20000; calls.chart = 0; r = await ask('/live?symbols=AAA,IWM'); assert.equal(calls.chart, 0); assert.equal(r.body.quotes.AAA.o, 6.97);
      // v7 закрылся: цены идут графиком, открытия на месте; после 429 v7 не дёргается, графики работают
      clock += 20000; v7 = 429; dead.clear(); r = await ask(U); assert.equal(r.body.src, 'chart'); assert.equal(r.body.quotes.AAA.p, 7.2); assert.equal(r.body.quotes.CCC.o, 49.5);
      clock += 20000; calls.v7 = 0; r = await ask(U); assert.equal(calls.v7, 0); assert.equal(r.body.quotes.IWM.o, 263.87);
      // молчит всё — последний ответ с пометкой
      clock += 91000; for (const s of Object.keys(px)) dead.add(s); r = await ask(U); assert.equal(r.body.stale, true); assert.equal(r.body.quotes.AAA.p, 7.2);
      assert.equal((await ask('/live?symbols=')).status, 400); assert.equal((await ask('/nope')).status, 404);
      // сводка бота: приём по токену, чтение по паролю страницы, старая и чужая не принимаются
      const put = (body, tok = 'tok') => ask('/feed', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { Authorization: 'Bearer ' + tok } });
      const read = (p = 'pw') => ask('/feed', { headers: p ? { Authorization: 'Bearer ' + p } : {} });
      assert.equal((await read()).status, 404); assert.equal((await read('')).status, 401); assert.equal((await read('tok')).status, 401); assert.equal((await put(FEED(), 'pw')).status, 401, 'пароль страницы не даёт права записи'); assert.equal((await put(FEED())).status, 200);
      assert.equal((await read()).body.days.length, 3);
      env.PAGE_PASSWORD = 'пароль 1'; assert.equal((await read(encodeURIComponent('пароль 1'))).status, 200, 'пароль кириллицей'); assert.equal((await read('pw')).status, 401); env.PAGE_PASSWORD = 'pw'; assert.equal((await put({ ...FEED(), built: '2026-12-15T00:00:00Z' })).status, 409);
      assert.equal((await put({ ...FEED(), account: 'U1' })).status, 400, 'лишнее поле наружу не уходит'); assert.equal((await put('x')).status, 400); assert.equal((await ask('/feed', { method: 'DELETE' })).status, 405);
    } finally { globalThis.caches = realCaches; globalThis.fetch = realFetch; Date.now = realNow; }
  });
  ok('плашка о пропущенных днях: опоздание SEC и сбой сборки — разные слова (случай 30.12.2026)', () => {
    const say = (cov, now = '2026-12-30T14:48:00Z', list = null, extra = {}) => staleNote({ liveLastDay: '2026-12-28', built: '2026-12-30T11:33:22.811Z', liveCoverage: { '2026-12-28': { status: 'complete', at: '2026-12-29T11:44:16Z' }, ...cov }, ...extra }, at(now), list);
    const np = { '2026-12-29': { status: 'not-published', at: '2026-12-30T11:19:38Z' } }, clean = n => n && { ...n, text: n.text.replaceAll(NB, ' ').replaceAll(' 2026', '') };
    let n = clean(say(np)); assert.equal(n.kind, 'sec');
    assert.equal(n.text, 'SEC ещё не выложила перечень подач за 29 декабря: проверили 30 декабря в 06:19 по Нью-Йорку. Данные добавятся сами, когда он выйдет, делать ничего не нужно.');
    // список на сервере: по ленте, по индексу (SEC опоздала, но выложила), прежний
    n = clean(say(np, undefined, { listFor: '2026-12-29', source: 'feed' })); assert.equal(n.kind, 'sec'); assert.match(n.text, /^SEC ещё не выложила .* делать ничего не нужно\. Утренний список для бота за 29 декабря уже есть\.$/);
    // у сервера уже список за следующий день: опоздавшим остаётся 29-е
    for (const source of ['index', 'feed']) assert.match(clean(say(np, '2026-12-31T03:15:00Z', { listFor: '2026-12-30', source })).text, /^SEC ещё не выложила перечень подач за 29 декабря: .* за 30 декабря уже есть\.$/);
    n = clean(say(np, undefined, { listFor: '2026-12-29', source: 'index' })); assert.equal(n.kind, 'sec'); assert.match(n.text, /^SEC выложила перечень подач за 29 декабря с опозданием\./);
    for (const l of [{ listFor: '2026-12-28', source: 'index' }, { listFor: null }, { listFor: '<b>' }, {}]) assert.ok(!/список/.test(say(np, undefined, l).text));
    // до срока и после выхода индекса плашки нет
    assert.equal(say(np, '2026-12-30T13:59:00Z'), null); assert.equal(say(np, undefined, null, { liveLastDay: '2026-12-29' }), null);
    for (const m of [null, undefined, {}, { liveLastDay: 'x' }]) assert.equal(staleNote(m, at('2026-12-30T14:48:00Z')), null);
    // «не выложила» — только чистый ответ SEC, полученный после 22:00 того дня и не давнее 26 часов
    const day = (at, x = {}) => ({ '2026-12-29': { status: 'not-published', at, ...x } });
    assert.equal(say(day('2026-12-30T03:28:00Z')).kind, 'sec', 'вечерняя проверка, 22:28');
    for (const [c, why] of [[{}, 'о дне нет записи'], [day('2026-12-29T21:36:00Z'), 'проверяли в 16:36, до выхода индекса'], [day('2026-12-30T11:19:38Z', { error: 'HTTP 503' }), 'индекс не скачался'],
      [day('x'), 'нет времени'], [{ '2026-12-29': { status: 'partial', at: '2026-12-30T11:19:38Z' } }, 'другой ответ'], [null, 'нет покрытия']]) assert.equal(say(c).kind, 'build', why);
    assert.equal(say(np, '2026-12-31T13:19:00Z').kind, 'sec'); assert.equal(say(np, '2026-12-31T13:20:00Z').kind, 'build', 'проверка старше 26 часов: сборка встала');
    n = clean(say({}, undefined, { listFor: '2026-12-29', source: 'index' }));
    assert.equal(n.text, 'Страница не получила данные SEC за 29 декабря. Последняя сборка — 30 декабря в 06:33 по Нью-Йорку. Утренний список для бота за 29 декабря уже есть. Следующая сборка попробует снова. Если завтра после обновления страницы надпись останется, нужно разобраться:');
    assert.ok(!/Последняя сборка/.test(say({}, undefined, null, { built: 'x' }).text));
    // два дня подряд — уже не «ждать»: встали сборки после дневной проверки; SEC сменила адрес, и день закрыт без индекса (07–08.12.2026)
    n = clean(say(day('2026-12-30T16:05:00Z'), '2026-12-31T15:00:00Z')); assert.equal(n.kind, 'build'); assert.match(n.text, /^Страница не получила данные SEC с 29 декабря\. .* Само не прошло, нужно разобраться:$/);
    const hole = (x, l = '2026-12-29') => ({ liveLastDay: l, liveCoverage: { '2026-12-23': { status: 'complete' }, '2026-12-24': { status: 'holiday' }, '2026-12-28': { status: 'holiday', ...x }, '2026-12-29': { status: 'holiday', ...x }, '2026-12-30': { status: 'not-published', at: '2026-12-31T11:19:00Z' } } });
    n = clean(staleNote(hole({ error: 'индекса нет, а SEC по календарю работала' }), at('2026-12-31T15:00:00Z'))); assert.equal(n.kind, 'build'); assert.match(n.text, /^Страница не получила данные SEC с 28 декабря\. Само не прошло/);
    n = clean(staleNote(hole({}), at('2026-12-31T15:00:00Z'))); assert.equal(n.kind, 'sec', 'закрытие SEC без ошибки — не сбой'); assert.match(n.text, /за 30 декабря/);
    // первый пропущенный день ищется через праздник и выходные
    n = clean(staleNote({ liveLastDay: '2026-12-31', liveCoverage: { '2027-01-04': { status: 'not-published', at: '2027-01-05T11:19:00Z' } } }, at('2027-01-05T14:30:00Z'))); assert.equal(n.kind, 'sec'); assert.match(n.text, /за 4 января/);
  });
  ok('выпуск страницы: одна метка у всех файлов, все модули в карте, в web/ нет папок', () => {
    const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8'), map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1]).imports;
    const marks = new Set([...html.matchAll(/\?v=([\w.-]+)/g)].map(m => m[1])); assert.equal(marks.size, 1, [...marks].join());
    const files = readdirSync(join(ROOT, 'web')); assert.ok(files.every(f => statSync(join(ROOT, 'web', f)).isFile()), 'daily.yml копирует web/* без вложенных папок');
    for (const f of files.filter(x => x.endsWith('.js'))) for (const m of readFileSync(join(ROOT, 'web', f), 'utf8').matchAll(/^\s*import\s[^;]*?from\s+'(\.\/[\w.-]+)'/gm)) assert.ok(map[m[1]], `${f}: ${m[1]} нет в карте`);
    for (const [k, v] of Object.entries(map)) { assert.ok(files.includes(k.slice(2)), k); assert.ok(v.startsWith(k + '?v=')); }
    assert.ok(html.indexOf('importmap') < html.indexOf('type="module"'));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let n = 0;
  const fail = (name, e) => { console.error(`FAIL: ${name}\n  ${e.stack}`); process.exitCode = 1; };
  await pageTests((name, fn) => { try { fn(); n++; } catch (e) { fail(name, e); } }, async (name, fn) => { try { await fn(); n++; } catch (e) { fail(name, e); } });
  console.log(`Самотесты страницы: ${n} ok${process.exitCode ? ', ЕСТЬ ПАДЕНИЯ' : ''}`);
}
