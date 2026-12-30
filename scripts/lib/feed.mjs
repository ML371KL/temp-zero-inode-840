// Лента формы 4 на весь день (VPS): журнал сборщика, сверка с дневным индексом EDGAR, слияние строк в шард живого контура.
// Зачем: два независимых пути к одному списку. Индекс form.ГГГГММДД.idx выходит в ~22:03 ET и один раз, лента getcurrent живёт весь день.
// Расхождение (в ленте есть, в индексе нет) — признак неполного индекса; нет индекса к 23:30 ET — список собирается по ленте с пометкой.
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { addDaysIso } from './util.mjs';
import { nyWall, nyToMs } from './nytime.mjs';
import { marketCloseEt } from './calendar.mjs';

// timeoutMs и retries — запрос к SEC: 10 с и один повтор (худший случай ~22 с вместо 230); backDays — за сколько прошлых дней сборщик
// читает журналы при старте (длинные выходные); blindExitMin — слепота, после которой сборщик выходит с ошибкой (не меньше blindMinTicks
// сбоев подряд): тревога юнита примерно через четверть часа, перезапусков не больше четырёх в час.
// fileWaitMin — сколько минут с первого ответа «нет файла» (404 или 403 хранилища) или оборванного файла ждём файл подачи. Время, а не
// число попыток: CDN SEC отдаёт закэшированный ответ «нет файла» 300 с (замер 01.12.2026, аудит опозданий ленты), а прежние 18 попыток
// (6 × 3) по такту ~16 с кончались через 270–300 с — подача, на которую CDN держал такой ответ, выпадала бы из очереди до конца дня.
// maxNetFails — сколько сбоев сети по одной подаче терпим за запуск (сбой сети попытку не списывает и время ожидания не запускает:
// иначе короткий сбой выбивал бы из очереди первые подачи до конца дня).
// rthIntervalSec — шаг опроса в основную сессию биржи (09:30 — закрытие): по форме, принятой SEC в торговые часы, считается сигнал
// контура B бота (lib/intraday.mjs), и минута ожидания в начале стоит ему 0,09% на сделку. Лимит SEC — 10 запросов в секунду с
// адреса, лента держит не больше 2,5.
export const FEED = { from: '06:00', until: '22:00', intervalSec: 45, rthIntervalSec: 15, rthFrom: '09:30', keepDays: 14, fileWaitMin: 15, maxNetFails: 20, timeoutMs: 10000, retries: 1, backDays: 4, blindExitMin: 15, blindMinTicks: 3 };
export const feedFile = (dir, nyDate) => join(dir, `${nyDate}.jsonl`);
// Шаг опроса ленты в момент nowMs, секунд: rth — в основную сессию торгового дня (в сокращённый день она кончается в 13:00), base — в
// остальное время. rth не задан или не меньше base — всегда base.
export function feedIntervalSec(nowMs, base = FEED.intervalSec, rth = FEED.rthIntervalSec, p = FEED) {
  if (!(rth > 0) || rth >= base) return base;
  const day = nyWall(nowMs).slice(0, 10), close = marketCloseEt(day);
  if (!close) return base;
  return nowMs >= nyToMs(`${day}T${p.rthFrom}`) && nowMs < nyToMs(`${day}T${close}`) ? rth : base;
}
// Запись form журнала годится ночной сборке вместо своей загрузки: разобрана той же ревизией разбора, файл скачан целиком, подана в
// день индекса. Одно условие на оба места — первый источник форм (live.mjs --feed-dir) и добор недоставших (morning-build.mjs).
export const feedFormUsable = (f, day, rev) => !!f && f.rev === rev && f.end === true && f.filed === day && Array.isArray(f.trades);
// Запись другой ревизии разбора (или до 11.2026, без rev и end), но не оборванная: годится только как крайнее средство — на последней
// попытке сборки, когда свою загрузку ждать уже некогда; подача при этом остаётся в доборе, день — неполным.
export const feedFormStale = (f, day) => !!f && f.end !== false && f.filed === day && Array.isArray(f.trades);

// Журнал JSONL, по записи в строке:
//   run  — старт сборщика; seen — номер подачи замечен в ленте {acc, cik, ciks, form, filed, upd, t} (ciks — CIK всех записей формы
//          в ленте, с 12.2026; у прежних записей только cik);
//   form — полный .txt скачан и разобран {acc, filed, at, acs, w, rev, end, trades, amend, att?, path?} (строки P и S — как у живого контура;
//          rev — ревизия разбора PARSER_REV, end — файл скачан целиком; у записей до 11.2026 этих полей нет; acs — время приёма SEC
//          с секундами по Нью-Йорку, w — когда запись сделана (UTC): их читает только процесс сигналов, сборка списка — нет;
//          att — с какой попытки скачан файл, если не с первой; path — адрес, если не первый из filingPaths);
//   stat — такт опроса {t, polls, errors, forms, pending, gap, misses, retried}.
// Оборванная последней строка (убили процесс посреди записи) не ломает чтение.
export function parseFeedJournal(text) {
  const out = { seen: new Map(), forms: new Map(), stats: [], runs: [] };
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object') continue;
    if (r.k === 'seen') out.seen.set(r.acc, r);
    else if (r.k === 'form') out.forms.set(r.acc, r);
    else if (r.k === 'stat') out.stats.push(r);
    else if (r.k === 'run') out.runs.push(r);
  }
  return out;
}

// Журналы за последние дни (подача 22:00–06:00 ET попадает в журнал соседнего дня) одним объектом
export function loadFeed(dir, nyDate, back = 2) {
  const all = { seen: new Map(), forms: new Map(), stats: [], runs: [] };
  for (let k = back; k >= 0; k--) {
    const f = feedFile(dir, addDaysIso(nyDate, -k));
    if (!existsSync(f)) continue;
    const j = parseFeedJournal(readFileSync(f, 'utf8'));
    for (const [a, r] of j.seen) all.seen.set(a, r);
    for (const [a, r] of j.forms) all.forms.set(a, r);
    all.stats.push(...j.stats); all.runs.push(...j.runs);
  }
  return all;
}

// Удалить журналы старше keepDays
export function pruneFeed(dir, nyDate, keepDays = FEED.keepDays) {
  if (!existsSync(dir)) return 0;
  const cut = addDaysIso(nyDate, -keepDays);
  let n = 0;
  for (const f of readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cut) { unlinkSync(join(dir, f)); n++; }
  return n;
}

const isForm4 = f => f === '4' || f === '4/A' || f == null;

// Сверка ленты с индексом дня D. indexAccs — Set номеров подач Form 4/4A из form.idx.
// extra — разобранные подачи дня D, которых нет в индексе (индекс неполон); missing — есть в индексе, нет в ленте (слепые зоны ленты:
// подачи до начала её работы, глубже 300 записей, форма не дождалась скачивания); unparsed — замечены лентой, но не скачаны.
export function reconcile(feed, indexAccs, day) {
  const seen = [...feed.seen.values()].filter(s => s.filed === day && isForm4(s.form));
  const parsed = [...feed.forms.values()].filter(f => f.filed === day);
  const parsedSet = new Set(parsed.map(f => f.acc));
  const feedSet = new Set([...seen.map(s => s.acc), ...parsedSet]);
  return {
    indexed: indexAccs.size, seen: feedSet.size, parsed: parsed.length,
    extra: parsed.filter(f => !indexAccs.has(f.acc)).map(f => f.acc),
    missing: [...indexAccs].filter(a => !feedSet.has(a)).length,
    unparsed: seen.filter(s => !parsedSet.has(s.acc)).map(s => s.acc),
  };
}

// Видела ли лента день подачи целиком (30.12.2026: SEC не выложила индекс за 29.12). Условие строгое: сомневается — день не целый.
// Журнал пишет сборщик (scripts/vps/feed-collector.mjs); обычные значения — по журналам 16–29.12.2026.
//   startBy  — первый запуск дня не позже (обычно 06:00:00–06:00:01; EDGAR принимает подачи с 06:00);
//   pageMax  — столько записей дня за один приём страницы (в странице 100, обычно до 58) — почти вся страница новая: лента молчала, и
//              если следующая страница не ответила, подачи с неё потеряны без отметки «разрыв» (считаются CIK записей seen);
//   quietMin — столько минут без новых подач (обычно до 74): SEC могла отвечать пустой или застывшей лентой без единой ошибки;
//   tailMin  — то же от последней подачи до 22:00 (обычно до 12, в день после Дня благодарения — 26): среди дня сборщик ленту догоняет, в конце —
//              уже нет, и вечерние подачи потеряны.
export const FEED_DAY = { startBy: '06:10', pageMax: 80, quietMin: 120, tailMin: 30 };
// -> { forms: Map разобранных подач дня, unparsed, why }; why — null (день целый) или причина. Подачи дня ищутся и в журналах после него,
// по upTo: замеченная последним тактом качается следующим утром. Перезапуск среди дня целости не мешает: сборщик догоняет ленту по страницам, а
// выпавшая из очереди подача (stat.dropped) видна в unparsed. День без единой подачи при исправном сборщике — why null и пустой forms: SEC закрыта.
export function feedDay(dir, day, rev, upTo = day, p = FEED_DAY) {
  const own = loadFeed(dir, day, 0), all = loadFeed(dir, upTo, Math.round((Date.parse(upTo) - Date.parse(day)) / 864e5) + 2);
  const at = hm => nyToMs(`${day}T${hm}`);
  const forms = new Map([...all.forms].filter(([, f]) => f.filed === day));
  const unparsed = [...all.seen.values()].filter(s => (s.filed ?? day) === day && !all.forms.has(s.acc)).length;
  const end = own.stats.at(-1), run = own.runs.at(-1);
  // Счётчики stat — за запуск. После прошлого удачного отрезка ошибок не прибавилось — значит, последний такт дня ленту прочитал
  const prev = own.stats.findLast(s => s.t >= run?.start && s.polls !== end.polls);
  const seen = [...own.seen.values()].filter(s => (s.filed ?? day) === day);
  let page = 0, pageMax = 0, quiet = 0, last = at(FEED.from);
  for (const s of seen) {
    const t = Date.parse(s.t);
    page = (t - last > 200 ? 0 : page) + (s.ciks?.length ?? 1);        // записи одной страницы пишутся подряд, страницы — не чаще 400 мс
    pageMax = Math.max(pageMax, page); quiet = Math.max(quiet, t - last); last = t;
  }
  const tail = (at(FEED.until) - last) / 60e3;
  quiet /= 60e3;
  const why = !run ? 'сборщик не работал'
    : !(Date.parse(own.runs[0].start) <= at(p.startBy)) ? `сборщик начал позже ${p.startBy}`
    : !(end?.end && Date.parse(end.t) >= at(FEED.until)) ? `сборщик не доработал до ${FEED.until}`
    : own.stats.some(s => s.gaps) ? 'в ленте разрыв'
    : end.errors !== (prev?.errors ?? 0) ? `сбой опроса перед самым концом дня`
    : unparsed ? `не разобрано подач: ${unparsed}`
    : [...forms.values()].some(f => !feedFormUsable(f, day, rev)) ? 'подачи разобраны другой ревизией разбора'
    : pageMax >= p.pageMax ? 'страница ленты пришла почти целиком новой'
    : seen.length && !(quiet <= p.quietMin) ? `${Math.round(quiet)} мин без новых подач`
    : seen.length && !(tail <= p.tailMin) ? `${Math.round(tail)} мин без новых подач перед концом дня`
    : null;
  return { forms, unparsed, why };
}

// Влить строки подач accs из ленты в шард живого контура (тот же ключ строки, что у live.mjs: подача|код|дата сделки|класс бумаги).
// Уже лежащие строки не замещаются. Возвращает число добавленных строк.
export function mergeFeedRows(shard, forms, accs) {
  const key = r => `${r.acc}|${r.code}|${r.tdate}|${r.sec ?? ''}`;
  const byKey = new Map((shard.trades ?? []).map(r => [key(r), r]));
  const haveAmend = new Set((shard.amend ?? []).map(a => a.acc));
  let added = 0;
  for (const acc of accs) {
    const f = forms.get(acc);
    if (!f) continue;
    for (const r of f.trades ?? []) if (!byKey.has(key(r))) { byKey.set(key(r), r); added++; }
    for (const a of f.amend ?? []) if (!haveAmend.has(a.acc)) { haveAmend.add(a.acc); (shard.amend ??= []).push(a); }
  }
  shard.trades = [...byKey.values()];
  return added;
}

// ---------- лента EDGAR getcurrent (atom) ----------
// -> [{ acc, cik, ciks, form, updated, filed }] по одному на форму: одна форма встречается в ленте несколько раз
// (эмитент и каждый инсайдер). cik — из первой записи формы, ciks — CIK всех её записей по порядку (адреса файла подачи — filingPaths).
// updated — время из ленты, но ИСТИНА — <ACCEPTANCE-DATETIME> в самой форме.
export function parseAtom(xml) {
  const out = [], byAcc = new Map();
  for (const m of String(xml ?? '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const acc = /accession-number=(\d{10}-\d{2}-\d{6})/.exec(e)?.[1] ?? /\/(\d{10}-\d{2}-\d{6})-index\.htm/.exec(e)?.[1];
    const href = /<link[^>]*href="([^"]+)"/.exec(e)?.[1] ?? '';
    const cik = /\/data\/(\d+)\//.exec(href)?.[1];
    const form = /<category[^>]*term="([^"]+)"/.exec(e)?.[1] ?? /<title>\s*([^\s<]+)/.exec(e)?.[1] ?? null;
    if (!acc || !cik) continue;
    const had = byAcc.get(acc);
    if (had) { if (!had.ciks.includes(Number(cik))) had.ciks.push(Number(cik)); continue; }
    // «Filed:» — дата подачи по правилам SEC (та же, что в дневном индексе); в ленте она лежит в экранированном описании записи
    const filed = /Filed:(?:&lt;\/b&gt;|<\/b>)?\s*(\d{4}-\d{2}-\d{2})/.exec(e)?.[1] ?? null;
    const rec = { acc, cik: Number(cik), ciks: [Number(cik)], form, updated: /<updated>([^<]+)<\/updated>/.exec(e)?.[1] ?? null, filed };
    byAcc.set(acc, rec);
    out.push(rec);
  }
  return out;
}
// Полный .txt подачи скачан целиком: кончается закрывающим тегом документа. Оборванный ответ дал бы «разобранную» форму без сделок.
export const formComplete = txt => /<\/SEC-DOCUMENT>\s*$/.test(String(txt ?? ''));
// Путь полного .txt формы под Archives/ (fetchFiling добавляет https://www.sec.gov/Archives/): в папке подачи и старый — тот же, что в
// дневном индексе form.idx и у ночной сборки
export const filingPath = (cik, acc) => `edgar/data/${cik}/${acc.replace(/-/g, '')}/${acc}.txt`;
export const legacyPath = (cik, acc) => `edgar/data/${cik}/${acc}.txt`;
// Все адреса полного .txt подачи в порядке попыток: сначала старые пути всех её CIK (первая запись ленты, затем остальные), потом пути
// в папке подачи. Это один и тот же файл, но у каждого адреса своя запись в кэше CDN SEC. Зачем (аудит опозданий ленты 01.12.2026):
// CDN держит ответ «нет файла» (404) 300 с; если кто-то спросил файл за секунды до того, как SEC его выложила, все повторы в эти 5 минут
// получают тот же 404, хотя файл уже лежит. Так «отравлены» бывают пути в папке подачи — у обоих CIK (на папку ведёт ссылка каждой
// записи ленты getcurrent); старые пути в живом опыте отдавали файл сразу.
export function filingPaths(ciks, acc) {
  const list = [...new Set((Array.isArray(ciks) ? ciks : [ciks]).map(Number).filter(c => Number.isInteger(c) && c > 0))];
  return [...list.map(c => legacyPath(c, acc)), ...list.map(c => filingPath(c, acc))];
}
