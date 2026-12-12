// Загрузка и дедупликация сделок; вселенная эмитентов.
import { readJsonGz, readJson } from './util.mjs';
import { exchangeAt, sameInstrumentAsLatest } from './symbols.mjs';
import { secKey } from './edgar.mjs';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// TXSE (Техасская фондовая биржа) — с 25.08.2026 справочник SEC переводит туда эмитентов с двойным листингом
// (ET, SUN, DDS, TCBI, IBOC, OBK, CECO, SUNC, USAC): до 11.2026 их покупки считались внебиржевыми.
export const ALLOWED_EXCHANGES = new Set(['NYSE', 'Nasdaq', 'CBOE', 'TXSE']);
// Площадки, которые однозначно внебиржевые. Всё прочее незнакомое решает реестр символов на дату сделки.
export const OTC_EXCHANGES = new Set(['OTC']);

function readShard(path) {
  const raw = readJsonGz(path, null);
  if (!raw) return { trades: [], amend: [] };
  return Array.isArray(raw) ? { trades: raw, amend: [] } : { trades: raw.trades ?? [], amend: raw.amend ?? [] };
}

// Все сделки из шардов с дедупликацией и разрешением поправок 4/A.
// Возвращает { trades, stats } — stats нужен для честного meta.json.
export function loadAllTrades(dataDir) {
  const dir = join(dataDir, 'trades');
  if (!existsSync(dir)) return { trades: [], stats: {} };
  const files = readdirSync(dir).filter(f => f.endsWith('.json.gz')).sort();

  // Ключ строки включает класс бумаги: одна подача может содержать покупки нескольких
  // классов (Class A + Class C), и без этого вторая строка молча затирала бы первую.
  const rowKey = r => `${r.acc}|${r.code}|${r.tdate}|${secKey(r.sec)}`;
  const byKey = new Map();
  const amend = [];
  // Датасетные строки приоритетнее live: они прошли нормализацию SEC
  for (const f of files.filter(x => x !== 'live.json.gz')) {
    const s = readShard(join(dir, f));
    for (const r of s.trades) byKey.set(rowKey(r), r);
    amend.push(...s.amend);
  }
  {
    const s = readShard(join(dir, 'live.json.gz'));
    for (const r of s.trades) if (!byKey.has(rowKey(r))) byKey.set(rowKey(r), r);
    amend.push(...s.amend);
  }

  // Поправки 4/A находят оригинал по содержательному ключу (поздняя поправка оставляет на его дате суммы оригинала — resolveAmendments). Количество акций в ключ НЕ
  // входит: поправки чаще всего правят именно его, и тогда оригинал с ошибочным числом
  // (встречались строки на сотни миллиардов долларов) остался бы в выборке вторым экземпляром.
  // С исходной формой объединяется ТОЛЬКО поправка (resolveAmendments): две исходные формы одного лица за одну дату сделки —
  // это разные покупки (KOD 30.09.2026: три формы Baker Bros на $58,6 / $35,0 / $60,5 млн), их складываем.
  // Лицо в ключе — наименьший CIK подателей, а не первый по порядку: в датасете SEC порядок подателей произвольный и у исходной
  // формы и поправки разный (в 2026q3 первый податель датасета не совпал с первым подателем формы у 18 подач из 26). Поправка с
  // несколькими подателями поэтому не находила исходную строку и оставалась вторым «первым раскрытием» со своей датой: 242 строки
  // покупок за 2016–2026, около 5 лишних событий в год (CVNA: форма 14.06.2022 и поправка 15.06.2022; аудит форм 17.11.2026, A2).
  const groups = new Map();
  for (const r of byKey.values()) {
    const k = `${r.cik}|${ownerKeyOf(r)}|${r.tdate}|${r.code}|${secKey(r.sec)}`;
    (groups.get(k) ?? groups.set(k, []).get(k)).push(r);
  }
  // Второй проход — только для поправок, не нашедших исходную форму: поправка, добавившая или убравшая подателя с наименьшим
  // номером, получает другой ключ (TMUS 15.03.2018: к форме на $13,3 млн добавлен податель с меньшим CIK; 11 таких поправок за
  // 2016–2026). Группа из одних поправок ищет исходную форму среди строк того же эмитента, даты сделки, кода и класса по
  // пересечению составов подателей. Исходные формы разных лиц между собой не объединяются; подходящих групп несколько — не трогаем.
  const rejoined = rejoinOrphanAmendments(groups);
  const out = [];
  let replaced = 0, exactDups = 0, keptOriginals = 0;
  for (const g of groups.values()) {
    if (g.length === 1) { out.push(g[0]); continue; }
    const res = resolveAmendments(g);
    replaced += res.replaced; exactDups += res.exactDups; keptOriginals += res.keptOriginals;
    out.push(...res.rows);
  }

  // Аннулирующие поправки НЕ детектируются намеренно. Признак «4/A без строк P/S» выглядит
  // логично, но на реальных данных таких поправок 84% (правки грантов, деривативов, адреса),
  // а инсайдеры регулярно подают несколько форм за день — сопоставление по дате подачи
  // гасило настоящие покупки, включая целые кластеры. Отличить «поправка убрала сделку» от
  // «поправка касается другой строки» можно только сохраняя ВСЕ строки формы, а не только
  // P/S. Пока этого нет, безопаснее не гасить ничего: маркеры поправок лежат в shard.amend.
  return {
    trades: out,
    stats: { raw: byKey.size, replacedByAmendment: replaced, exactDuplicates: exactDups, separateOriginals: keptOriginals, amendments: amend.length, rejoinedAmendments: rejoined },
  };
}

// groups — Map(ключ -> строки). Группа из одних поправок (4/A) присоединяется к единственной группе того же эмитента, даты сделки,
// кода и класса, где есть исходная форма и хотя бы один общий податель. Возвращает число присоединённых строк.
export function rejoinOrphanAmendments(groups) {
  const bucketOf = r => `${r.cik}|${r.tdate}|${r.code}|${secKey(r.sec)}`;
  const ownersOf = g => { const s = new Set(); for (const r of g) for (const o of r.owners ?? []) if (o?.cik > 0) s.add(o.cik); return s; };
  const buckets = new Map();
  for (const [k, g] of groups) { const b = bucketOf(g[0]); (buckets.get(b) ?? buckets.set(b, []).get(b)).push(k); }
  let n = 0;
  for (const keys of buckets.values()) {
    if (keys.length < 2) continue;
    for (const k of keys) {
      const g = groups.get(k);
      if (!g || g.some(r => r.form !== '4/A')) continue;
      const mine = ownersOf(g);
      if (!mine.size) continue;
      const hosts = keys.filter(h => h !== k && groups.has(h) && groups.get(h).some(r => r.form !== '4/A') && [...ownersOf(groups.get(h))].some(c => mine.has(c)));
      if (hosts.length !== 1) continue;
      groups.get(hosts[0]).push(...g); groups.delete(k); n += g.length;
    }
  }
  return n;
}

// Устойчивый признак состава подателей строки: наименьший CIK (0 — подателей нет). От порядка подателей не зависит.
export function ownerKeyOf(r) {
  let m = 0;
  for (const o of r.owners ?? []) if (o?.cik > 0 && (!m || o.cik < m)) m = o.cik;
  return m;
}

// Строки одного эмитента, лица, даты сделки, кода и класса из РАЗНЫХ подач.
//  · Исходные формы (4) с одинаковыми акциями и ценой — повторная подача одного и того же: одна строка.
//  · Разные исходные формы — разные покупки: остаются все.
//  · Поправка (4/A) находит строку, которую правит: с датой подачи, равной её dateOfOriginalSubmission,
//    иначе с тем же числом акций, иначе последнюю раньше неё. Строка остаётся на дате первой подачи (и с её временем приёма).
//    Суммы: поправка, поданная позже дня исходной формы, их не меняет — вечером дня подачи известна только исходная форма; поправка в
//    данные не идёт, её дата — в famend строки (справочно). Поправка, поданная в тот же день, правит строку (к вечеру она уже известна).
//    До 12.2026 и поздняя поправка вставала на дату исходной формы со своими суммами — заглядывание на день-два вперёд: CIM 2020,
//    FLT 2017 и SYY 2016 добавили сделки, которых в исходной форме не было, DKS 2021 исправила 227 000 акций на 27 000 (задание
//    09.12.2026, В6; находка 2.6 проверки audit-840-verify-fable-2026-12-09).
//    Поправка без исходника в данных — первое раскрытие, остаётся со своей датой и суммами.
// Ревизия данных 11.2026: поправки и поздние формы со своей датой не дают перевеса D+1
// (события с 4/A 2016–2026, скор ≥2: −0,05%, t −0,1), а в утреннем списке выглядели свежими (CVNA 05.10 к сделке 31.07).
export function resolveAmendments(group) {
  const byDate = (a, b) => (a.fdate < b.fdate ? -1 : a.fdate > b.fdate ? 1 : (a.acc < b.acc ? -1 : 1));
  const originals = group.filter(r => r.form !== '4/A').sort(byDate);
  const amends = group.filter(r => r.form === '4/A').sort(byDate);
  const rows = [];
  let exactDups = 0, replaced = 0;
  for (const o of originals) {
    if (rows.some(x => x.sh === o.sh && x.px === o.px)) { exactDups++; continue; }
    rows.push(o);
  }
  const keptOriginals = Math.max(0, rows.length - 1);
  for (const a of amends) {
    const prior = rows.filter(x => x.fdate <= a.fdate);
    const target = prior.find(x => a.orig && (x.fdate === a.orig || x.fdate0 === a.orig))
      ?? prior.find(x => x.sh === a.sh)
      ?? (prior.length ? prior[prior.length - 1] : null);
    if (!target) { rows.push(a); continue; }
    replaced++;
    const first = target.fdate0 ?? target.fdate;
    const at = target.at ?? a.at;
    const merged = a.fdate === first
      ? { ...a, fdate: first, fdate0: first, famend: a.fdate, ...(at ? { at } : {}) }    // поправка того же дня — известна вечером дня подачи
      : { ...target, fdate0: first, famend: a.fdate };                                   // поздняя — суммы исходной формы
    rows.splice(rows.indexOf(target), 1, merged);
  }
  return { rows, replaced, exactDups, keptOriginals };
}

// Эмитенты справочника по биржам — для meta.json и журнала цен.
export function exchangeCounts(ref) {
  const out = {};
  for (const v of ref.values()) { const k = v?.exchange ?? 'нет'; out[k] = (out[k] ?? 0) + 1; }
  return out;
}

// Справочник тикеров: { cik: {ticker, exchange, name} }
export function loadTickerRef(dataDir) {
  const raw = readJson(join(dataDir, 'reference', 'tickers.json'), {});
  return new Map(Object.entries(raw).map(([cik, v]) => [Number(cik), v]));
}

// Текущий тикер по CIK (переименования FB->META); иначе — тикер из самой формы
export function resolveTicker(row, ref) {
  const cur = ref.get(row.cik);
  if (cur?.ticker) return cur.ticker.toUpperCase();
  return row.t || null;
}

// ---------- Классы акций (задание 09.12.2026, Б1; audit-840-verify-fable-2026-12-09, раздел 2.1) ----------
// У эмитента с несколькими биржевыми листингами (Biglari BH-A и BH, Liberty Media FWONA и FWONK, Zillow ZG и Z, Greif GEF и GEF-B)
// справочник даёт один тикер — первый листинг CIK, и до 12.2026 он доставался всем строкам эмитента: покупка класса B Biglari
// ($357) записывалась на класс A ($1 850), покупка Liberty SiriusXM — на Formula One. Тикер формы ненадёжен: Biglari пишет «BH»
// и у покупок класса A, Liberty — «LSXMA» у Formula One и серии C, Zillow и Greif — оба класса сразу («Z AND ZG», «GEF, GEF-B»).
// Надёжна цена: закрытие дня сделки у купленного класса рядом с ценой формы, у другого класса — нет (у Biglari в пять раз дальше).
// Правило: эмитент с одним листингом — как раньше (переименования FB→META не трогаются). С несколькими — кандидаты: первый листинг
// справочника; листинги, которые называет сама форма; листинг-«сосед» первого с буквой класса из названия бумаги (Class B у GEF —
// GEF-B, Class C у LILA — LILAK: у компаний Liberty серия C — буква K); тикеры формы вне нынешних листингов, если реестр символов
// подтверждает, что на дату сделки это тот же инструмент, что и сейчас (LSXMK: класс ушёл в другую компанию, ряд остался). Прочие
// листинги (привилегированные, облигации, юниты эмитента) кандидатами не становятся. Выбор: буква класса из названия бумаги однозначно
// указывает кандидата и его закрытие не дальше CLASS_PX_MAX от цены формы (или ряда у него нет) — он (Under Armour пишет «UA» и у
// класса A — это UAA, даже когда UA на краю порога ближе по цене; «Class B» у Lennar — LEN-B); иначе — ряд, чьё закрытие дня сделки
// явно ближе к цене формы; иначе — нынешний листинг, который называет форма, если он один; иначе — справочник.
export const CLASS_PX_MAX = 0.10;     // ближайший кандидат — не дальше 10% от цены формы
export const CLASS_PX_GAP = 0.02;     // второй дальше ближайшего вдвое и ещё на 2 п.п.: Z 20,20 и ZG 20,84 при цене формы 20,00 — Z
export const CLASS_PX_SOLO = 0.05;    // цена есть у одного кандидата: он — если не дальше 5%

// Тикер к общему виду: верхний регистр, разделитель класса — дефис (BH.A, BH/A, BH A → BH-A)
export function normTicker(t) {
  return String(t ?? '').trim().toUpperCase().replace(/[./\s]+/g, '-').replace(/^-+|-+$/g, '');
}
const bare = t => normTicker(t).replace(/-/g, '');      // BH-A, BH.A, BHA — одно и то же; GEFB и GEF-B — тоже

// Тикеры из поля формы: «GEF, GEF-B», «Z AND ZG», «MOGA/MOGB» — по отдельности; «BH.A», «BRK/B» — один тикер с классом
export function formTokens(t) {
  const s = String(t ?? '').toUpperCase().replace(/\bAND\b/g, ',').replace(/[;&]/g, ',');
  const out = [];
  for (const part of s.split(/[,\s]+/)) {
    if (!part) continue;
    const sl = part.split('/');
    for (const p of (sl.length === 2 && sl[0].length >= 2 && sl[1].length >= 2 ? sl : [part])) {
      const n = normTicker(p);
      if (plausibleTicker(n) && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

// Биржевые листинги эмитента, если их не меньше двух; иначе null. ref-запись: {ticker, exchange, all?: [[тикер, биржа]…]}
export function classListings(cur) {
  if (!Array.isArray(cur?.all)) return null;
  const out = [...new Set(cur.all.filter(x => Array.isArray(x) && ALLOWED_EXCHANGES.has(x[1])).map(x => normTicker(x[0])).filter(plausibleTicker))];
  return out.length >= 2 ? out : null;
}

// Буква класса из названия бумаги: «Class B Common Stock» → B, «Series C Liberty SiriusXM Common Stock» → C; нет — null
export function classLetter(sec) {
  const m = /\b(?:class|series)\s+([A-Z])\b/i.exec(String(sec ?? ''));
  return m ? m[1].toUpperCase() : null;
}
// Буква класса тикера среди кандидатов: остаток после общего начала (UAA и UA → «A» и «»; BH-A и BH → «A» и «»)
function suffixLetters(cands) {
  const b = cands.map(bare);
  let k = 0;
  while (b.every(x => x.length > k && x[k] === b[0][k])) k++;
  return new Map(cands.map((t, i) => [t, b[i].slice(k)]));
}
const letterFits = (suf, x) => suf === x || (x === 'C' && suf === 'K');

// Кандидаты в тикер строки (см. выше); пусто — выбирать не из чего (один листинг или форма не называет другой класс)
export function classCandidates(row, ref, ranges = null) {
  const listings = classListings(ref.get(row.cik));
  if (!listings) return [];
  const byBare = new Map(listings.map(t => [bare(t), t]));
  const toks = formTokens(row.t);
  const base = normTicker(resolveTicker(row, ref));
  const named = toks.map(x => byBare.get(bare(x))).filter(Boolean);
  // сосед первого листинга по букве класса из названия: GEF + B, LILA + K (серия C), HEI + A; у тикера с буквой класса на конце —
  // от его основы (CRD-A → CRD-B, BRK-B → BRK-A)
  const x = classLetter(row.sec);
  const sib = [];
  if (x) {
    const b = bare(base), roots = [b, ...('ABCK'.includes(b.slice(-1)) && b.length >= 2 ? [b.slice(0, -1)] : [])];
    for (const r of roots) for (const l of (x === 'C' ? ['C', 'K'] : [x])) if (byBare.has(r + l)) sib.push(byBare.get(r + l));
  }
  const stale = ranges && row.tdate ? toks.filter(x => !byBare.has(bare(x)) && sameInstrumentAsLatest(ranges, x, row.tdate) === true) : [];
  const out = [...new Set([base, ...named, ...sib, ...stale])].filter(plausibleTicker);
  return out.length >= 2 ? out : [];
}

// Тикеры, ряды цен которых нужны для выбора класса строки (prices.mjs, lows.mjs): те же кандидаты
export function classFetchTickers(row, ref, ranges = null) {
  return classCandidates(row, ref, ranges);
}

// Чьи тикеры сейчас: справочник SEC, основной тикер и все листинги эмитента (тикер → множество CIK)
const ownersMemo = new WeakMap();
function tickerOwners(ref) {
  let m = ownersMemo.get(ref);
  if (!m) {
    m = new Map();
    for (const [cik, v] of ref) {
      for (const t of [v?.ticker, ...(Array.isArray(v?.all) ? v.all.map(x => x?.[0]) : [])]) {
        if (!t) continue;
        const b = bare(t);
        (m.get(b) ?? m.set(b, new Set()).get(b)).add(Number(cik));
      }
    }
    ownersMemo.set(ref, m);
  }
  return m;
}
// Тикер формы сейчас принадлежит другому эмитенту, и название бумаги строки этого не подтверждает (ревью #36, п. 3): SC II Acquisition
// (CIK 2076739) в форме 01.12.2025 пишет «KCHV» — это Kochav Defense Acquisition (CIK 2053799), реестр символов подтверждает лишь, что
// символ на дату сделки тот же инструмент, что сейчас, а не что он этого эмитента. Подтверждение — первое значимое слово имени того
// эмитента в названии бумаги («Kochav … Class A Ordinary Shares»).
const NAME_STOP = new Set(['THE', 'CORP', 'CORPORATION', 'INC', 'INCORPORATED', 'CO', 'COMPANY', 'LTD', 'LIMITED', 'PLC', 'LLC', 'HOLDINGS',
  'HOLDING', 'GROUP', 'ACQUISITION', 'ACQUISITIONS', 'TRUST', 'NEW', 'CLASS', 'SERIES', 'COMMON', 'STOCK', 'SHARES', 'ORDINARY']);
export function foreignTicker(row, ref, t) {
  const owners = tickerOwners(ref).get(bare(t));
  if (!owners?.size || owners.has(Number(row.cik))) return false;
  const sec = String(row.sec ?? '').toUpperCase();
  for (const o of owners) {
    const w = String(ref.get(o)?.name ?? '').toUpperCase().split(/[^A-Z0-9]+/).filter(x => x.length >= 3 && !NAME_STOP.has(x));
    if (w.length && new RegExp(`\\b${w[0]}\\b`).test(sec)) return false;
  }
  return true;
}

// Тикер строки с учётом класса. closeAt(тикер, дата) — номинальное закрытие ряда на дату сделки (или null); ranges — реестр
// символов (без него тикеры формы вне справочника кандидатами не становятся); nonCommon(название бумаги) — строка не обыкновенных
// акций (её класс не выбирается). Ответ: { T, how }: how — 'ref' (как раньше), 'price' (по закрытию дня сделки), 'title' (по букве
// класса из названия бумаги), 'form' (по тикеру формы).
export function resolveClass(row, ref, closeAt, { ranges = null, nonCommon = null } = {}) {
  const base = resolveTicker(row, ref);
  const cands = classCandidates(row, ref, ranges);
  if (!cands.length || !(row.px > 0) || !row.tdate || (nonCommon && nonCommon(row.sec))) return { T: base, how: 'ref' };
  const priced = [];
  for (const t of cands) {
    const c = closeAt(t, row.tdate);
    if (c > 0) priced.push({ t, d: Math.abs(c / row.px - 1) });
  }
  priced.sort((a, b) => a.d - b.d);
  const [p1, p2] = priced;
  let byPrice = p1 && (p2 ? p1.d <= CLASS_PX_MAX && p2.d >= 2 * p1.d + CLASS_PX_GAP : p1.d <= CLASS_PX_SOLO) ? p1.t : null;
  // Чужой тикер формы (foreignTicker; ревью #36, п. 3) — только по сравнению цен: у своего кандидата тоже есть закрытие на день сделки,
  // и цена явно ближе к чужому ряду. В одиночку (единственный ряд с ценой) и по букве класса он не выбирается — тогда справочник CIK.
  const foreign = new Set(cands.filter(t => foreignTicker(row, ref, t)));
  if (byPrice && foreign.has(byPrice) && !priced.some(p => !foreign.has(p.t))) byPrice = null;
  const own = cands.filter(t => !foreign.has(t));
  // буква класса и тикер формы не выбирают ряд, чья цена явно не сходится с ценой формы: «Series C Liberty SiriusXM» при кандидатах
  // FWONA и FWONK — это не FWONK (Formula One серии C), а другой бизнес
  const dOf = new Map(priced.map(p => [p.t, p.d]));
  const plausible = t => !dOf.has(t) || dOf.get(t) <= CLASS_PX_MAX;
  // Однозначная буква класса — раньше цены (ревью #36, п. 1): Under Armour 14.05.2026 — «UA», «Class A», цена формы 4,97 при UAA 5,11
  // и UA 4,99; по цене на краю порога выходил UA. Ряда у кандидата буквы нет («Class B» у Lennar, ряда LEN-B ещё нет) — тоже он, а не
  // единственный ряд с ценой. how — 'price', когда цена выбрала бы того же кандидата.
  const x = classLetter(row.sec);
  if (x && own.length) {
    const suf = suffixLetters(own);
    const fit = own.filter(t => letterFits(suf.get(t), x));
    if (fit.length === 1 && plausible(fit[0])) return { T: fit[0], how: fit[0] === byPrice ? 'price' : 'title' };
  }
  if (byPrice) return { T: byPrice, how: 'price' };
  const listings = new Map(classListings(ref.get(row.cik)).map(t => [bare(t), t]));
  const named = [...new Set(formTokens(row.t).map(x => listings.get(bare(x))).filter(Boolean))];
  if (named.length === 1 && plausible(named[0])) return { T: named[0], how: 'form' };
  return { T: base, how: 'ref' };
}

// Ключ слоя минимумов дня (reference/lows.csv.gz: тикер ФОРМЫ и дата) для строки с тикером T. Слой собран по тикеру формы, поэтому
// у переименований (FB → META) и тикеров вне справочника ключ прежний. Но если форма называет нынешний листинг эмитента, а ряд строки —
// другой класс (форма «BH», класс A), минимум дня — ряда строки: гейт сравнивает цену формы с закрытием и минимумом одного ряда.
// Форма пишет тот же тикер в другом виде («BH.A», «BRK/B»), и он — листинг эмитента: ключ — T (ревью #36, п. 5), под ним lows.mjs
// добирает минимумы кандидатов; старые строки слоя под написанием формы читает запасной ключ (lowsKeys).
export function lowsTicker(row, T, ref) {
  const toks = formTokens(row.t);
  const listings = classListings(ref.get(row.cik));
  if (toks.length === 1 && bare(toks[0]) === bare(T)) return listings?.some(l => bare(l) === bare(T)) ? T : row.t;
  if (listings && toks.some(x => listings.some(l => bare(l) === bare(x)))) return T;
  return row.t;
}
// Ключи слоя минимумов строки по порядку: lowsTicker и, если форма пишет тот же тикер иначе, — поле формы как есть (слой до 12.2026
// хранил «BH.A», «BRKB», «NYSE: SRG» под написанием формы)
export function lowsKeys(row, T, ref) {
  const lt = lowsTicker(row, T, ref);
  const toks = formTokens(row.t);
  return lt !== row.t && toks.length === 1 && bare(toks[0]) === bare(lt) ? [lt, row.t] : [lt];
}

// 'listed' — NYSE/Nasdaq/CBOE сейчас; 'otc' — исключаем; 'unknown' — площадка неизвестна.
//
// Справочник SEC содержит только ЖИВЫЕ компании. Раньше делистнутый эмитент всегда получал
// 'unknown' и попадал во вселенную, даже если его бумага никогда не торговалась на бирже:
// проверить площадку было нечем. Измерено — так проходили 1392 тикера и 26 тыс. покупок,
// то есть 12% выборки, и они же составляли большую часть «пропавших цен».
// Теперь при отсутствии эмитента в справочнике площадка берётся из реестра символов
// НА ДАТУ СДЕЛКИ (lib/symbols.mjs). 'unknown' остаётся только там, где реестр не знает символа.
export function issuerCategory(row, ref, ranges = null) {
  const cur = ref.get(row.cik);
  if (cur && cur.exchange) {
    if (ALLOWED_EXCHANGES.has(cur.exchange)) return 'listed';
    if (OTC_EXCHANGES.has(cur.exchange)) return 'otc';
    // Незнакомая площадка (как TXSE до 11.2026): не считаем её внебиржевой по умолчанию, спрашиваем реестр
    if (ranges && /^\d{4}-\d{2}-\d{2}$/.test(row.tdate ?? '')) {
      const kind = exchangeAt(ranges, (cur.ticker || row.t || '').toUpperCase(), row.tdate);
      if (kind) return kind === 'listed' ? 'listed' : 'otc';
    }
    return 'unknown';
  }
  if (ranges && /^\d{4}-\d{2}-\d{2}$/.test(row.tdate ?? '')) {
    const t = (cur?.ticker || row.t || '').toUpperCase();
    const kind = exchangeAt(ranges, t, row.tdate);
    if (kind) return kind === 'listed' ? 'listed' : 'otc';
  }
  return 'unknown';
}

const TICKER_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;
export function plausibleTicker(t) {
  return !!t && TICKER_RE.test(t) && t !== 'NONE' && t !== 'N/A' && t !== 'NA';
}
