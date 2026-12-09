// EDGAR: квартальные структурированные датасеты Forms 3/4/5, daily-index, XML Form 4.
// Нормализованная строка сделки (схема v2):
// { acc, form, fdate, tdate, cik, t, owners:[{cik,name,rel,title}], code, sh, px, val,
//   own, di, b5, orig, fn:{...} }
// Шард: { v:2, trades:[...], amend:[{acc,cik,owners,orig,rows}] } — amend нужен для
// детекции аннулированных сделок (4/A без строк, которые были в оригинале).
import { politeFetch, parseTsv, secDate, num, isIsoDate } from './util.mjs';
import { zipExtract } from './zip.mjs';
import { rowFootnoteFlags, holdingFootnoteFlags, fnIds } from './footnotes.mjs';
import { parseFpiIdx, FPI_FORM_RE, fullIndexUrl, fullIndexText } from './fpi.mjs';

export const SHARD_VERSION = 3;
// Ревизия разбора уже собранных строк (сноски, даты). Рост номера НЕ сбрасывает шард и не задерживает
// сегодняшний день: live.mjs перечитывает окно [from, lastDay] в остаток бюджета (state.reread) и
// замещает строки подач свежим разбором. 1 — разбор до 11.2026; 2 — природа сделки только по
// сноскам полей сделки, сноски к остатку и форме владения — в fnh (ревизия данных, П2).
// 3 — аудит форм 17.11.2026: агрегат строки по нормализованному названию класса; покупка с кодом «выбытие» помечается (ad);
// C/F только из титула офицера, без примечаний формы; «Vice President» — не C.
export const PARSER_REV = 3;
// То же для квартальных датасетов: backfill.mjs перечитывает кварталы с меньшей ревизией и замещает
// строки на месте (как при смене схемы, но без смены SHARD_VERSION и без задержки живого контура).
// 3 — флажок 10b5-1 «true» и сноски со всех полей сделки датасета (EQUITY_SWAP_TRANS_CD_FN и др.).
// 4 — аудит форм 17.11.2026: то же, что PARSER_REV 3 (агрегат по классу, код «выбытие», «Vice President»).
export const QUARTER_REV = 4;
// Поля датасета, сноски к которым описывают пакет, а не сделку (см. П2 в FIXES-COLLECT.md)
const HOLD_FN_FIELDS = new Set(['NATURE_OF_OWNERSHIP_FN', 'DIRECT_INDIRECT_OWNERSHIP_FN', 'SHRS_OWND_FOLWNG_TRANS_FN', 'VALU_OWND_FOLWNG_TRANS_FN']);

// Остаток владения (SHRS_OWND_FOLWNG_TRANS) относится к КОНКРЕТНОЙ форме владения, а не
// к лицу: прямой пакет и пакет «через траст» — разные счётчики. Строки одной подачи мы
// агрегируем (одна покупка часто разбита на несколько ценовых строк), и раньше в ключ
// агрегации не входил признак D/I: прямой и косвенный пакеты складывались, а остаток
// брался из случайно последней строки. Купленные акции при этом суммируются верно —
// портится именно остаток, а с ним прирост позиции dOwn.
// Измерено на 3 кварталах: смешанных агрегатов 3.2%, и ключ с D/I устраняет лишь 15%
// арифметических невозможностей — остальное это НЕСКОЛЬКО КОСВЕННЫХ пакетов у одного
// лица (траст, супруга, LLC), которым Form 4 не даёт структурного ключа вовсе.
// Поэтому: (1) считаем остаток по форме владения, (2) внутри формы берём МАКСИМУМ —
// при разбиении одной покупки на ценовые строки остаток растёт, и итоговый в последней;
// (3) там, где однозначно сопоставить нельзя, отдаём null вместо правдоподобного числа.
function foldOwnership(forms, code) {
  const out = { di: 'D', sh: 0, own: null, ownD: null, shD: null };
  const keys = [...forms.keys()];
  for (const [, f] of forms) out.sh += f.sh;
  out.di = keys.length > 1 ? 'M' : (keys[0] ?? 'D');
  const pick = f => f.own === null ? null : (code === 'S' ? f.ownMin : f.ownMax);
  const direct = forms.get('D');
  if (direct) { out.shD = Math.round(direct.sh); out.ownD = pick(direct); }
  // Остаток отдаём только для однородной строки: у смешанной он относился бы к одной
  // из форм, а sh — к обеим, и прирост позиции получился бы завышенным без всякого признака.
  if (keys.length === 1) out.own = pick(forms.get(keys[0]));
  return out;
}

// Адрес квартальных датасетов SEC сменился: 2026q2 (09.07.2026) и 2026q3 (07.10.2026) лежат под
// /files/datastandardsinnovation/, прежние — под /files/structureddata/. По старому адресу новые кварталы
// отвечают 404, и бэкфил считал их «не опубликованными». Пробуем оба пути, новый первым.
export const DATASET_URLS = q => [
  `${edgarBase()}/files/datastandardsinnovation/data/insider-transactions-data-sets/${q}_form345.zip`,
  `${edgarBase()}/files/structureddata/data/insider-transactions-data-sets/${q}_form345.zip`,
];

// Ключ класса бумаги для склейки строк: XML формы хранит название с экранированием (&quot;), датасет SEC —
// в кавычках CSV; длина обрезки у них разная. Без нормализации одна и та же строка получала два ключа
// (188 строк 04–09.2026), и при загрузке квартала строки задвоились бы.
export function secKey(s) {
  return String(s ?? '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 40);
}
// Название класса, как оно ложится в строку шарда (поле sec), и ключ агрегата внутри одной подачи. Агрегат обязан строиться по
// ТОМУ ЖЕ ключу, что потом у строки шарда: до 11.2026 он строился по сырому названию, и «Common Stock» с «Common stock» в одной
// форме давали два агрегата с одним ключом строки — в шарде оставался один, часть сделки терялась (217 случаев за 2016–09.2026,
// 84 покупки, 24 с потерей от $100 тыс.; аудит форм 17.11.2026, M6).
const SEC_LEN = 60;
const secOf = s => String(s ?? '').slice(0, SEC_LEN);
const aggKey = (code, tdate, sec, disposed) => `${code}|${tdate}|${secKey(secOf(sec))}${disposed ? '|D' : ''}`;
// Покупка (код P) с кодом «выбытие» (D) в поле «приобретение/выбытие» — не покупка: в форме бумаги ушли от лица (917 строк за
// 2016–09.2026; в основном списке ~1 событие в год, результат −0,65%; аудит форм 17.11.2026, M7). Такие строки складываются
// отдельно от обычных покупок той же подачи, даты и класса. Обычные покупки есть — в шард идёт только их агрегат (ключ строки тот
// же, что и раньше, поэтому перечитывание замещает строку на месте). Обычных нет — идёт агрегат «выбытий» с пометкой ad: 'D',
// его отсеивает гейт disposed. Выбрасывать строку нельзя: бэкфил при росте ревизии замещает строки по ключу и ничего не удаляет,
// прежняя строка осталась бы в шарде навсегда.
const isDisposedBuy = (code, ad) => code === 'P' && String(ad ?? '').trim().toUpperCase() === 'D';
function dropShadowedDisposals(agg) {
  for (const [k, a] of agg) if (a.ad === 'D' && agg.has(k.slice(0, -2))) agg.delete(k);
}

export function quarterList(fromYear, toYear, toQ) {
  const out = [];
  for (let y = fromYear; y <= toYear; y++)
    for (let q = 1; q <= 4; q++) {
      if (y === toYear && q > toQ) break;
      out.push(`${y}q${q}`);
    }
  return out;
}

// Роли: строка RPTOWNER_RELATIONSHIP вида "Officer, Director" -> флаги.
// C (CEO/президент) и F (CFO) выводятся из титула — ключевой срез скоринга.
export function relFlags(relStr, title) {
  const s = (relStr || '').toLowerCase();
  let rel = '';
  if (s.includes('director')) rel += 'D';
  if (s.includes('officer')) rel += 'O';
  if (s.includes('tenpercent') || s.includes('10%')) rel += 'T';
  if (s.includes('other')) rel += 'X';
  return roleFlags(rel, title);
}

// Буквы роли из титула офицера: C — CEO или президент, F — финансовый директор; определяются независимо («President and CFO» — CF).
// «Vice President» — не президент: до 11.2026 слово president ловило и его (7,4% меток C в истории), а «Vice President & CFO»
// получал C вместо F (аудит форм 17.11.2026, находка 7).
const VICE_PRES_RE = /\bvice[\s-]*pres(?:ident)?\b\.?/g;
export function titleFlags(title) {
  const t = (title || '').toLowerCase();
  const noVice = t.replace(VICE_PRES_RE, ' ');
  return (/\bceo\b|chief\s+exec|\bpres(?:ident)?\b/.test(noVice) ? 'C' : '')
    + (/\bcfo\b|chief\s+fin|principal\s+financial/.test(t) ? 'F' : '');
}
// Флажки формы плюс буквы титула. Признак «офицер» события (C, F или O в rel) от правки вице-президентов меняться не должен:
// вице-президент без флажка офицера раньше был офицером через букву C — теперь получает O (офицер по титулу).
export function roleFlags(rel, title) {
  const tf = titleFlags(title);
  const viceOnly = !tf && !rel.includes('O') && new RegExp(VICE_PRES_RE.source).test((title || '').toLowerCase());
  return (rel || 'X') + (viceOnly ? 'O' : '') + tf;
}

// Квартальный zip -> { trades, amend }. Только коды P и S, формы 4/4A, без своп-сделок.
export function normalizeQuarterZip(zipBuf) {
  const subs = new Map();
  // Самая ранняя дата подачи формы 3/4/5 (любой, с поправками) по эмитенту в этом квартале — для справочника «первая форма по
  // эмитенту» (lib/fpi.mjs): эмитент без форм до закона 2026 года — новый податель.
  const first = {};
  for (const r of parseTsv(zipExtract(zipBuf, 'SUBMISSION.tsv').toString('utf8'))) {
    const issuer = Number(r.ISSUERCIK), filed = secDate(r.FILING_DATE);
    if (issuer > 0 && filed && !(first[issuer] <= filed)) first[issuer] = filed;
    if (r.DOCUMENT_TYPE !== '4' && r.DOCUMENT_TYPE !== '4/A') continue;
    subs.set(r.ACCESSION_NUMBER, {
      form: r.DOCUMENT_TYPE,
      fdate: secDate(r.FILING_DATE),
      cik: Number(r.ISSUERCIK),
      t: (r.ISSUERTRADINGSYMBOL || '').trim().toUpperCase(),
      // Флажок плана SEC пишет то «1»/«0», то «true»/«false» (2026q3: 3 798 «1» и 1 237 «true»). До 11.2026
      // признавалась только «1», и каждая четвёртая отмеченная форма датасета читалась как дискреционная.
      b5: ['1', 'true'].includes(String(r.AFF10B5ONE ?? '').trim().toLowerCase()) ? 1 : 0,
      orig: secDate(r.DATE_OF_ORIG_SUB),
      remarks: r.REMARKS || '',
    });
  }
  const owners = new Map();
  for (const r of parseTsv(zipExtract(zipBuf, 'REPORTINGOWNER.tsv').toString('utf8'))) {
    if (!subs.has(r.ACCESSION_NUMBER)) continue;
    const list = owners.get(r.ACCESSION_NUMBER) ?? [];
    list.push({
      cik: Number(r.RPTOWNERCIK),
      name: r.RPTOWNERNAME,
      rel: relFlags(r.RPTOWNER_RELATIONSHIP, r.RPTOWNER_TITLE),
      title: r.RPTOWNER_TITLE || '',
    });
    owners.set(r.ACCESSION_NUMBER, list);
  }
  // Сноски: acc -> { F1: текст }
  const notes = new Map();
  const fnBuf = zipExtract(zipBuf, 'FOOTNOTES.tsv');
  if (fnBuf) {
    for (const r of parseTsv(fnBuf.toString('utf8'))) {
      if (!subs.has(r.ACCESSION_NUMBER)) continue;
      const m = notes.get(r.ACCESSION_NUMBER) ?? new Map();
      m.set(r.FOOTNOTE_ID, r.FOOTNOTE_TXT || '');
      notes.set(r.ACCESSION_NUMBER, m);
    }
  }

  // Агрегация по (accession, code, tdate): множественные строки одной сделки по разным ценам
  const agg = new Map();
  const rowCount = new Map(); // acc -> число строк P/S (для детекции аннулирующих 4/A)
  for (const r of parseTsv(zipExtract(zipBuf, 'NONDERIV_TRANS.tsv').toString('utf8'))) {
    const sub = subs.get(r.ACCESSION_NUMBER);
    if (!sub) continue;
    if (r.TRANS_CODE !== 'P' && r.TRANS_CODE !== 'S') continue;
    rowCount.set(r.ACCESSION_NUMBER, (rowCount.get(r.ACCESSION_NUMBER) ?? 0) + 1);
    if (r.EQUITY_SWAP_INVOLVED === '1' || r.EQUITY_SWAP_INVOLVED === 'true') continue;
    const tdate = secDate(r.TRANS_DATE);
    const sh = num(r.TRANS_SHARES), px = num(r.TRANS_PRICEPERSHARE);
    if (!tdate || !sh || sh <= 0) continue;
    // Класс бумаги важен: в Table I попадают и привилегированные акции, и варранты —
    // их цена не сопоставима с котировкой обыкновенных, а сигнал у них другой природы
    const disposed = isDisposedBuy(r.TRANS_CODE, r.TRANS_ACQUIRED_DISP_CD);
    const key = `${r.ACCESSION_NUMBER}|${aggKey(r.TRANS_CODE, tdate, r.SECURITY_TITLE, disposed)}`;
    const a = agg.get(key) ?? { sh: 0, cost: 0, forms: new Map(), fnIds: new Set(), holdIds: new Set(), sec: r.SECURITY_TITLE || '', ...(disposed ? { ad: 'D' } : {}) };
    a.sh += sh;
    a.cost += sh * (px ?? 0);
    // Учёт по форме владения (см. foldOwnership): остаток относится к ней, а не к лицу
    const di = r.DIRECT_INDIRECT_OWNERSHIP === 'I' ? 'I' : 'D';
    const f = a.forms.get(di) ?? { sh: 0, own: null, ownMin: null, ownMax: null };
    f.sh += sh;
    const own = num(r.SHRS_OWND_FOLWNG_TRANS);
    // Одна покупка обычно разбита на несколько ценовых строк, и остаток в них НАРАСТАЕТ:
    // итоговый — наибольший. Раньше брался остаток случайно последней строки, из-за чего
    // прирост позиции ошибался на порядок (HY 2019-03-27: +500% вместо +1%).
    // У продаж остаток, наоборот, убывает — там итоговый наименьший.
    if (own !== null) {
      f.own = own;
      f.ownMin = f.ownMin === null ? own : Math.min(f.ownMin, own);
      f.ownMax = f.ownMax === null ? own : Math.max(f.ownMax, own);
    }
    a.forms.set(di, f);
    // Природу сделки определяют только сноски к полям самой сделки. Сноски к остатку и форме владения
    // описывают пакет («в остатке есть N акций из DRIP/ESPP») — раньше они отсеивали обычные покупки
    // (66% отсевов DRIP/ESPP в 2016–2026, CEO Uber $10 млн 10.09.2026). Они идут в теги (fnh).
    // Поля сделки — все *_FN, кроме полей остатка и формы владения: сноска о плане 10b5-1 бывает и на
    // EQUITY_SWAP_TRANS_CD_FN (Nippon Life в CRBG, 2026q3), и на TRANS_TIMELINESS_FN.
    for (const [k, v] of Object.entries(r)) {
      if (!v || !k.endsWith('_FN')) continue;
      for (const id of fnIds(v)) (HOLD_FN_FIELDS.has(k) ? a.holdIds : a.fnIds).add(id);
    }
    a.acc = r.ACCESSION_NUMBER; a.code = r.TRANS_CODE; a.tdate = tdate;
    agg.set(key, a);
  }
  dropShadowedDisposals(agg);

  const trades = [];
  for (const a of agg.values()) {
    const sub = subs.get(a.acc);
    const noteMap = notes.get(a.acc);
    const rowTexts = noteMap ? [...a.fnIds].map(id => noteMap.get(id)).filter(Boolean) : [];
    const holdTexts = noteMap ? [...a.holdIds].filter(id => !a.fnIds.has(id)).map(id => noteMap.get(id)).filter(Boolean) : [];
    const allTexts = noteMap ? [...noteMap.values()] : [];
    if (sub.remarks) allTexts.push(sub.remarks); // Remarks часто содержит дату плана 10b5-1
    const px = a.sh > 0 ? a.cost / a.sh : null;
    const ow = foldOwnership(a.forms, a.code);
    const fn = rowFootnoteFlags(rowTexts, allTexts, holdTexts);
    const fnh = holdingFootnoteFlags(holdTexts, fn);
    trades.push({
      acc: a.acc, form: sub.form, fdate: sub.fdate, tdate: a.tdate,
      cik: sub.cik, t: sub.t,
      owners: owners.get(a.acc) ?? [],
      code: a.code, sh: Math.round(a.sh),
      px: px !== null ? Math.round(px * 10000) / 10000 : null,
      val: Math.round(a.cost),
      own: ow.own, di: ow.di, ownD: ow.ownD, shD: ow.shD, b5: sub.b5,
      orig: sub.orig ?? null,
      sec: secOf(a.sec),
      fn, ...(Object.keys(fnh).length ? { fnh } : {}),
      ...(a.ad ? { ad: a.ad } : {}),
    });
  }

  // Маркеры поправок: нужны, чтобы отличить «4/A правит строку» от «4/A аннулирует сделку»
  const amend = [];
  for (const [acc, sub] of subs) {
    if (sub.form !== '4/A' || !sub.orig) continue;
    amend.push({
      acc, cik: sub.cik, orig: sub.orig,
      owners: (owners.get(acc) ?? []).map(o => o.cik),
      rows: rowCount.get(acc) ?? 0,
    });
  }
  return { v: SHARD_VERSION, trades, amend, first };
}

export async function fetchQuarter(q) {
  let status = null;
  for (const url of DATASET_URLS(q)) {
    const res = await politeFetch(url);
    status = res.status;
    if (res.body) return { status, data: normalizeQuarterZip(res.body), url };
  }
  return { status, data: null };
}

// ---- Живой контур: daily-index ----

// Строка form.idx: «Form Type | Company Name | CIK | Date Filed | File Name» колонками фиксированной
// ширины. Резать по «2+ пробела» нельзя: в именах подателей встречается двойной пробел
// («DANIELS  ROBERT P», «MURDOCH  KEITH RUPERT») — колонки съезжают, путь превращается в дату и уходит
// в 404 (17 строк за 65 дней в 08–11.2026). Поэтому поля берутся с КОНЦА строки: путь, дата, CIK.
const IDX_LINE_RE = /^(4|4\/A)\s{2,}.*?\s(\d{1,10})\s+(\d{8}|\d{4}-\d{2}-\d{2})\s+(edgar\/data\/\S+\.txt)\s*$/;
export const accOfPath = p => /(\d{10}-\d{2}-\d{6})\.txt$/.exec(p ?? '')?.[1] ?? String(p ?? '').replace(/^.*\//, '').replace(/\.txt$/, '');
export function parseFormIdx(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = IDX_LINE_RE.exec(line.replace(/\r$/, ''));
    if (!m) continue;
    out.push({ form: m[1], cik: Number(m[2]), path: m[4], acc: accOfPath(m[4]) });
  }
  return out;
}
// Одна подача стоит в индексе по строке на эмитента и на каждого подателя (в среднем 2,08 строки):
// качать её нужно один раз. Порядок — первое вхождение.
export function uniqueFilings(entries) {
  const byAcc = new Map();
  for (const e of entries ?? []) if (!byAcc.has(e.acc)) byAcc.set(e.acc, e);
  return [...byAcc.values()];
}

// Корень архива EDGAR. Переопределяется только самотестами (EDGAR_BASE — локальный сервер).
export const edgarBase = () => process.env.EDGAR_BASE ?? 'https://www.sec.gov';

// Дневной индекс SEC: до 04.12.2026 — form.ГГГГММДД.idx; с 07.12.2026 form, master, crawler и sitemap за день SEC не выкладывает, есть
// index.ГГГГММДД.json — массив подач { cik, companyName, formType, dateFiled, fileName, url } с теми же строками, что были в form.idx (по
// строке на эмитента и на каждого подателя; совпадает строка в строку с company.ГГГГММДД.idx, который SEC выкладывает и сейчас). За 07–08.12 —
// 1 201 и 1 249 строк форм 4 и 4/A, 580 и 598 подач. Без .json прогон с датой следующих суток помечал будний день «праздником SEC»
// (livecal.mjs, missingIndexVerdict), и его формы в историю не попадали.
export function dayIndexUrls(iso) {
  const [y, m, d] = iso.split('-');
  const dir = `${edgarBase()}/Archives/edgar/daily-index/${y}/QTR${Math.ceil(Number(m) / 3)}`;
  return { idx: `${dir}/form.${y}${m}${d}.idx`, json: `${dir}/index.${y}${m}${d}.json` };
}
const DAY_IDX_PATH_RE = /^edgar\/data\/\S+\.txt$/;
// Разбор index.ГГГГММДД.json -> те же { entries, fpi }, что parseFormIdx и parseFpiIdx дают по form.idx, и bad — сколько строк не того вида
// пропущено (form.idx к таким строкам так же терпим: они просто не совпадают с образцом). Исключение — «индекс не скачался», а не пустой
// день: это не JSON или не массив (страница ошибки с кодом 200), либо строк не того вида половина и больше или ни одной формы 4 при битых
// строках — SEC сменила вид файла (переименовала поле): день не должен тихо закрыться пустым, сборка встаёт с ошибкой в покрытии.
// День без единой формы 4 при годных строках решает прогон (live.mjs).
export function parseDayIndexJson(text) {
  let rows;
  try { rows = JSON.parse(text); } catch (e) { throw new Error(`дневной индекс JSON не разобран: ${e.message}`); }
  if (!Array.isArray(rows)) throw new Error('дневной индекс JSON не того вида: не массив');
  const entries = [], fpi = [];
  let bad = 0;
  for (const r of rows) {
    if (!r || typeof r.formType !== 'string' || typeof r.fileName !== 'string') { bad++; continue; }
    const form = r.formType.trim(), path = r.fileName.trim(), cik = Number(r.cik);
    if (!Number.isInteger(cik) || cik <= 0 || cik >= 1e10) { bad++; continue; }
    if ((form === '4' || form === '4/A') && DAY_IDX_PATH_RE.test(path)) entries.push({ form, cik, path, acc: accOfPath(path) });
    else if (FPI_FORM_RE.test(form)) {
      const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(String(r.dateFiled ?? '').trim());
      if (m) fpi.push({ cik, date: `${m[1]}-${m[2]}-${m[3]}` });
    }
  }
  if (bad && (!entries.length || bad * 2 >= rows.length)) {
    throw new Error(`дневной индекс JSON: строк не того вида ${bad} из ${rows.length}, форм 4 — ${entries.length}: похоже, SEC сменила вид файла`);
  }
  return { entries, fpi, bad };
}

// Запасной источник дня — квартальный индекс full-index/ГГГГ/QTRn/form.gz. С 08.12.2026 ≈ 23:15 ET хранилище SEC отвечает 403 и на
// index.ГГГГММДД.json, а квартальный индекс SEC обновляет каждую ночь (≈ 22:09 ET), и в нём те же строки: за 07–08.12 — 1 201 и 1 248 строк
// форм 4 и 4/A против 1 201 и 1 249 в index.ГГГГММДД.json. День берётся по колонке «Date Filed» (в full-index даты с дефисами). День есть,
// если шапка «Last Data Received» не раньше него и за этот день в индексе есть хоть одна форма 4; иначе — «индекса нет» (праздник или ещё не
// вышел — решает прогон, как для дневного файла). Шапку не разобрать — последний день файла не берётся: он может быть неполным, если SEC
// обновит файл посреди дня. Файл 3–6 МБ сжатый: за процесс качается один раз на квартал; сбой загрузки тоже запоминается до конца процесса
// (следующий день прогона не ждёт тот же таймаут — «не достучались» для него сразу).
const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
export function fullIndexLastDay(text) {
  const m = /Last Data Received:\s+([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s+(\d{4})/.exec(String(text ?? '').slice(0, 4000));
  const mon = m && MONTHS[m[1].toLowerCase()];
  return mon ? `${m[3]}-${mon}-${m[2].padStart(2, '0')}` : null;
}
const IDX_DATE_RE = /\s(\d{4})-?(\d{2})-?(\d{2})\s+edgar\/data\/\S+\s*$/;
export function parseFullIndexDay(text, iso) {
  const last = fullIndexLastDay(text);
  if (last && last < iso) return null;
  const lines = [];
  let maxDate = '';
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = IDX_DATE_RE.exec(line);
    if (!m) continue;
    const d = `${m[1]}-${m[2]}-${m[3]}`;
    if (d > maxDate) maxDate = d;
    if (d === iso) lines.push(line);
  }
  if (!last && maxDate && iso >= maxDate) return null;
  const day = lines.join('\n');
  const entries = parseFormIdx(day);
  return entries.length ? { entries, fpi: parseFpiIdx(day), lastData: last } : null;
}
const fullIndexCache = new Map();
function fullIndexOf(iso, retries) {
  const [y, m] = iso.split('-');
  const url = fullIndexUrl(edgarBase(), y, Math.ceil(Number(m) / 3));
  if (!fullIndexCache.has(url)) {
    const p = politeFetch(url, { retries, timeoutMs: 60000 }).then(r => (r.body ? fullIndexText(r.body) : null));
    p.catch(() => {});   // неудача остаётся в кэше: повторные вызовы в этом процессе сразу получают то же исключение
    fullIndexCache.set(url, p);
  }
  return fullIndexCache.get(url);
}

// Дневной индекс. Порядок: index.ГГГГММДД.json → form.ГГГГММДД.idx → квартальный full-index (запасной, только с fullFallback: его передаёт
// сборка GitHub для прошедших дней и ночная сборка сервера, когда дневных файлов нет, а квартальный файл уже обновлён за день —
// vps/morning-build.mjs, fullIndexFresh). entries === null — дня нет ни
// в одном (праздник или ещё не вышел: SEC отвечает 403 хранилища). Сбой сети, 5xx и лимит SEC после повторов — исключение: «индекса нет» и
// «не достучались» — разные вещи. source — 'json' | 'idx' | 'full'.
// Первым спрашивается .json: .idx SEC больше не выкладывает, и его сбой не должен скрывать живой .json; .idx — для дней до 07.12.2026
// (перечитывание окна) и на случай, если SEC его вернёт.
export async function fetchDayIndex(iso, { retries = 4, fullFallback = false } = {}) {
  const urls = dayIndexUrls(iso);
  const j = await politeFetch(urls.json, { as: 'text', retries });
  if (j.body) return { status: j.status, source: 'json', ...parseDayIndexJson(j.body) };
  const { status, body } = await politeFetch(urls.idx, { as: 'text', retries });
  // fpi — строки того же индекса с отчётами иностранных частных эмитентов (20-F, 40-F, 6-K): справочник lib/fpi.mjs
  if (body) return { status, source: 'idx', entries: parseFormIdx(body), fpi: parseFpiIdx(body) };
  if (!fullFallback) return { status, entries: null };
  const text = await fullIndexOf(iso, retries);
  const day = text ? parseFullIndexDay(text, iso) : null;
  if (day) return { status: 200, source: 'full', entries: day.entries, fpi: day.fpi };
  return { status, entries: null };
}

// ---- Парсер XML Form 4 ----

function tag(xml, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? m[1].trim() : null;
}
function tagVal(xml, name) {
  const inner = tag(xml, name);
  if (inner === null) return null;
  const v = tag(inner, 'value');
  return v !== null ? v : inner.replace(/<[^>]*>/g, '').trim();
}
function allBlocks(xml, name) {
  const out = [];
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}
function boolVal(s) { return s === '1' || s === 'true'; }
// Дата XML-формы иногда приходит со смещением пояса: «2026-10-28-05:00» (агенты 0001477932 и 0001654954 —
// NEGG, ASPI, COSM, FONR, EML). Это та же календарная дата; раньше строка не проходила isIsoDate и
// транзакция выбрасывалась целиком. Возвращает «ГГГГ-ММ-ДД» или исходную строку без изменений.
export function normalizeXmlDate(s) {
  if (s === null || s === undefined) return s;
  const t = String(s).trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:T[\d:.]+)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(t);
  return m ? m[1] : t;
}
function unescapeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#\d+;/g, ' ').replace(/&amp;/g, '&');
}

// Время приёма формы из шапки полного .txt: «<ACCEPTANCE-DATETIME>20261103082635» — это время EDGAR
// по Нью-Йорку (проверено на 40 формах за 03.11.2026: все на дату подачи, с 08:26 до 21:20 — форма 4
// принимается до 22:00 ET, при UTC вечерние формы уходили бы за полночь). Возвращает
// «ГГГГ-ММ-ДДTчч:мм» или null; битое значение не бросает — поле необязательное.
export function acceptedAt(header) {
  const m = /<ACCEPTANCE-DATETIME>(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})\d{2}/.exec(header ?? '');
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  return isIsoDate(date) && Number(m[4]) < 24 && Number(m[5]) < 60 ? `${date}T${m[4]}:${m[5]}` : null;
}
// То же время с секундами — «ГГГГ-ММ-ДДTчч:мм:сс» по Нью-Йорку. Нужно только ленте на весь день (поле acs записи form журнала): по
// нему считается задержка «принято SEC → запись» и срок годности сигнала в торговые часы. Поле at строк остаётся минутным — оно
// идёт в morning.json.
export function acceptedAtSec(header) {
  const m = /<ACCEPTANCE-DATETIME>(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(header ?? '');
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  return isIsoDate(date) && Number(m[4]) < 24 && Number(m[5]) < 60 && Number(m[6]) < 60 ? `${date}T${m[4]}:${m[5]}:${m[6]}` : null;
}

// Полный .txt сабмишен -> { trades, amend } (та же схема, что из датасета)
export function parseForm4Txt(txt, acc, fdate) {
  const xm = /<XML>([\s\S]*?)<\/XML>/.exec(txt);
  if (!xm) return { trades: [], amend: [] };
  const xml = xm[1];
  if (!/<ownershipDocument/.test(xml)) return { trades: [], amend: [] };
  const docType = tag(xml, 'documentType');
  if (docType !== '4' && docType !== '4/A') return { trades: [], amend: [] };
  const issuer = tag(xml, 'issuer') ?? '';
  const cik = Number(tag(issuer, 'issuerCik'));
  const t = (tag(issuer, 'issuerTradingSymbol') || '').trim().toUpperCase();
  const b5 = boolVal(tagVal(xml, 'aff10b5One')) ? 1 : 0;
  const at = acceptedAt(txt.slice(0, xm.index));
  const orig = normalizeXmlDate(tagVal(xml, 'dateOfOriginalSubmission'));
  const remarks = unescapeXml(tag(xml, 'remarks') || '');

  const owners = allBlocks(xml, 'reportingOwner').map(o => {
    const rid = tag(o, 'reportingOwnerId') ?? '';
    const rr = tag(o, 'reportingOwnerRelationship') ?? '';
    let rel = '';
    if (boolVal(tagVal(rr, 'isDirector'))) rel += 'D';
    if (boolVal(tagVal(rr, 'isOfficer'))) rel += 'O';
    if (boolVal(tagVal(rr, 'isTenPercentOwner'))) rel += 'T';
    if (boolVal(tagVal(rr, 'isOther'))) rel += 'X';
    const title = unescapeXml(tag(rr, 'officerTitle') || '');
    return {
      cik: Number(tag(rid, 'rptOwnerCik')),
      name: unescapeXml(tag(rid, 'rptOwnerName') || ''),
      // Роль — только из титула офицера, как в разборе квартальных датасетов. До 11.2026 при пустом титуле C/F искались в
      // примечаниях формы, а те описывают чужие должности («…Deputy President of SMFG…»): буква доставалась всем подателям с
      // пустым титулом, событие получало ложный балл «офицер», которого нет в истории (аудит форм 17.11.2026, A1).
      rel: roleFlags(rel, title),
      title,
    };
  });

  // Сноски документа
  const noteMap = new Map();
  const fnBlock = tag(xml, 'footnotes') ?? '';
  const fnRe = /<footnote\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/footnote>/g;
  let fm;
  while ((fm = fnRe.exec(fnBlock))) noteMap.set(fm[1], unescapeXml(fm[2].replace(/<[^>]*>/g, ' ')));
  const allTexts = [...noteMap.values()];
  if (remarks) allTexts.push(remarks);

  const agg = new Map();
  const table = tag(xml, 'nonDerivativeTable') ?? '';
  let rows = 0;
  for (const tr of allBlocks(table, 'nonDerivativeTransaction')) {
    const coding = tag(tr, 'transactionCoding') ?? '';
    const code = tag(coding, 'transactionCode');
    if (code !== 'P' && code !== 'S') continue;
    rows++;
    if (boolVal(tag(coding, 'equitySwapInvolved'))) continue;
    const tdate = normalizeXmlDate(tagVal(tr, 'transactionDate'));
    const amounts = tag(tr, 'transactionAmounts') ?? '';
    const sh = num(tagVal(amounts, 'transactionShares'));
    const px = num(tagVal(amounts, 'transactionPricePerShare'));
    // Дата из XML не проходит никакой валидации на стороне SEC — проверяем сами
    if (!isIsoDate(tdate) || !sh || sh <= 0) continue;
    const post = tag(tr, 'postTransactionAmounts') ?? '';
    const own = num(tagVal(post, 'sharesOwnedFollowingTransaction'));
    const nature = tag(tr, 'ownershipNature') ?? '';
    const di = tagVal(nature, 'directOrIndirectOwnership') === 'I' ? 'I' : 'D';
    const secTitle = unescapeXml(tagVal(tr, 'securityTitle') ?? '');
    const disposed = isDisposedBuy(code, tagVal(amounts, 'transactionAcquiredDisposedCode'));
    const key = aggKey(code, tdate, secTitle, disposed);
    const a = agg.get(key) ?? { sh: 0, cost: 0, forms: new Map(), ids: new Set(), holdIds: new Set(), sec: secTitle, ...(disposed ? { ad: 'D' } : {}) };
    a.sh += sh; a.cost += sh * (px ?? 0);
    const f = a.forms.get(di) ?? { sh: 0, own: null, ownMin: null, ownMax: null };
    f.sh += sh;
    // Одна покупка обычно разбита на несколько ценовых строк, и остаток в них НАРАСТАЕТ:
    // итоговый — наибольший. Раньше брался остаток случайно последней строки, из-за чего
    // прирост позиции ошибался на порядок (HY 2019-03-27: +500% вместо +1%).
    // У продаж остаток, наоборот, убывает — там итоговый наименьший.
    if (own !== null) {
      f.own = own;
      f.ownMin = f.ownMin === null ? own : Math.min(f.ownMin, own);
      f.ownMax = f.ownMax === null ? own : Math.max(f.ownMax, own);
    }
    a.forms.set(di, f);
    // Сноски, привязанные к полям именно этой транзакции. Сноски к остатку (postTransactionAmounts) и
    // форме владения (ownershipNature) описывают пакет, а не сделку («в остатке есть N акций из DRIP»):
    // природу сделки они не определяют и идут в теги (fnh).
    const holdPart = (/<postTransactionAmounts>[\s\S]*?<\/postTransactionAmounts>/.exec(tr)?.[0] ?? '')
      + (/<ownershipNature>[\s\S]*?<\/ownershipNature>/.exec(tr)?.[0] ?? '');
    const txnPart = tr.replace(/<postTransactionAmounts>[\s\S]*?<\/postTransactionAmounts>/, '')
      .replace(/<ownershipNature>[\s\S]*?<\/ownershipNature>/, '');
    for (const idm of txnPart.matchAll(/<footnoteId\s+id="([^"]+)"/g)) a.ids.add(idm[1]);
    for (const idm of holdPart.matchAll(/<footnoteId\s+id="([^"]+)"/g)) a.holdIds.add(idm[1]);
    a.code = code; a.tdate = tdate;
    agg.set(key, a);
  }
  dropShadowedDisposals(agg);

  const trades = [];
  for (const a of agg.values()) {
    const rowTexts = [...a.ids].map(id => noteMap.get(id)).filter(Boolean);
    const holdTexts = [...a.holdIds].filter(id => !a.ids.has(id)).map(id => noteMap.get(id)).filter(Boolean);
    const ow = foldOwnership(a.forms, a.code);
    const fn = rowFootnoteFlags(rowTexts, allTexts, holdTexts);
    const fnh = holdingFootnoteFlags(holdTexts, fn);
    trades.push({
      acc, form: docType, fdate, tdate: a.tdate, cik, t, owners,
      code: a.code, sh: Math.round(a.sh),
      px: a.sh > 0 ? Math.round((a.cost / a.sh) * 10000) / 10000 : null,
      val: Math.round(a.cost), own: ow.own, di: ow.di, ownD: ow.ownD, shD: ow.shD, b5,
      orig: orig ?? null,
      sec: secOf(a.sec),
      fn, ...(Object.keys(fnh).length ? { fnh } : {}),
      ...(a.ad ? { ad: a.ad } : {}),
      // Необязательное поле: у строк квартальных датасетов и у старых строк живого шарда его нет
      ...(at ? { at } : {}),
    });
  }
  const amend = docType === '4/A' && orig
    ? [{ acc, cik, orig, owners: owners.map(o => o.cik), rows }]
    : [];
  return { trades, amend };
}

// Полный .txt подачи; null — подачи нет (404). Сбой и лимит SEC — исключение.
export async function fetchFiling(path, { retries = 4 } = {}) {
  const { body } = await politeFetch(`${edgarBase()}/Archives/${path}`, { as: 'text', retries });
  return body;
}

export async function fetchTickerRef() {
  const { body } = await politeFetch('https://www.sec.gov/files/company_tickers_exchange.json', { as: 'text' });
  if (!body) throw new Error('company_tickers_exchange.json недоступен');
  return parseTickerRef(JSON.parse(body));
}

// company_tickers_exchange.json → Map(cik → { ticker, exchange, name, all? }). ticker и exchange — первый листинг CIK (основной класс:
// так справочник жил до 12.2026, на нём стоят переименования и площадка эмитента). all — все листинги [[тикер, биржа]…] в порядке
// файла, только у эмитентов, у которых их больше одного: по ним выбирается класс строки (universe.mjs, resolveClass; задание
// 09.12.2026, Б1). Остальные записи — без all: файл справочника растёт на сотни записей, а не вдвое.
export function parseTickerRef(j) {
  const iCik = j.fields.indexOf('cik'), iT = j.fields.indexOf('ticker'),
    iEx = j.fields.indexOf('exchange'), iName = j.fields.indexOf('name');
  const byCik = new Map();
  for (const row of j.data) {
    const cik = row[iCik];
    const cur = byCik.get(cik);
    // Первый листинг CIK — основной класс акций
    if (!cur) { byCik.set(cik, { ticker: row[iT], exchange: row[iEx], name: row[iName] }); continue; }
    (cur.all ??= [[cur.ticker, cur.exchange]]).push([row[iT], row[iEx]]);
  }
  return byCik;
}
