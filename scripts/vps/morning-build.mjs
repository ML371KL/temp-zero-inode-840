// Сборка утреннего списка на VPS сразу после индекса EDGAR (~22:03 по Нью-Йорку), вместо ожидания ежедневной сборки на GitHub
// (внешний cron 03:25 UTC, на деле 22:25–23:25 ET, GitHub schedule опаздывал на часы). Ежедневная сборка остаётся: она пересчитывает всё
// полностью и страхует эту; обе пишут один и тот же файл morning.json, расхождения видны (crossCheck) и исправляются письмом-уточнением.
//
//   node scripts/vps/morning-build.mjs [--state /var/lib/insider840-morning] [--until 23:30] [--interval 120]
//        [--date ГГГГ-ММ-ДД] [--once] [--dry-run] [--no-letter] [--no-sync] [--no-live] [--no-index-check] [--data DIR]
//
// Шаги одной попытки (завершённые шаги в повторе не повторяются; попытки каждые --interval секунд до --until по Нью-Йорку):
//   1. индекс EDGAR за день D опубликован (form.ГГГГММДД.idx; с 07.12.2026 — index.ГГГГММДД.json)          — нет: ждём; D — праздник SEC: выходим без тревоги
//      дневных файлов нет, а квартальный full-index обновлён за D (HEAD, Last-Modified ≥ 22:00 ET) — шаг 3 с --full-index-fallback
//   2. ветка data (анонимный shallow-fetch открытого репозитория)      — в $STATE/repo, каждый раз чистое дерево
//   3. scripts/live.mjs: формы дня D                                   — SEC с VPS, ~0,2 с на форму
//   4. бары SPY и IWM за D и открытия дня входа                         — через воркер /bars (Yahoo с адреса VPS не трогаем); перекачиваются всегда
//   5. compute --only-morning --plan: бары D0 бумаг дня и бары дня      — докачка через воркер /bars (бумаги без кэша — со всей историей); бар,
//      входа у строк вчерашнего списка                                    уже лежащий в копии данных, перекачивается тоже: в ветку data его
//                                                                         мог записать прогон GitHub до закрытия торгов
//   6. compute --only-morning --builder vps                             — morning.json (листинг, счётчик)
//   7. PUT воркеру /morning                                             — панель берёт файл оттуда, если он свежее страницы
//      к отправляемому тексту прикладывается сводка бота ib840      — блок bot для страницы (scripts/lib/botsplit.mjs, файл
//      «что дал каждый контур», если бот её написал                   --bot-split); список не меняется, неудача вставки — не сбой
//   8. письмо (если в env есть TELEGRAM_*)                              — scripts/notify.mjs --sender vps; дубль исключает отметка в воркере
//   5а. бар D0, которого нет в ряду Yahoo, — из котировки того же ответа (мета: цена после закрытия за D0), остальное — у Tiingo
//      (lib/d0fill.mjs; Tiingo — с TIINGO_TOKEN) — тот же шаг у сборки GitHub; у SPY и IWM — уже на шаге 4: по бару SPY определяется D0.
//      Последним — сводки рынка Massive (lib/massive.mjs; с MASSIVE_LIST=1 и ключом): бар D0 и все пропущенные дни перед ним
//   9. дозапрос бара D0 (waitD0): события дня, которым Yahoo отдал ряд    — список уже отправлен; бар пришёл — список пересобирается и,
//      без бара D0, переспрашиваются каждые --interval секунд до сборки    если строки дня изменились, отправляется заново. Не с --once,
//      GitHub (GITHUB_BUILD_UTC), не позже --until                        --dry-run, --no-d0-wait и не когда письма идут с сервера
//  Лента на весь день (feed-collector.mjs, отдельный юнит): после шага 3 индекс сверяется с лентой — подачи, которые лента видела, а индекс нет,
//  добавляются в список (coverage.feed); нет индекса до последней попытки — список по ленте с пометкой source: "feed" и ошибкой выхода (тревога);
//  нет индекса за прошлые рабочие дни SEC — их формы тоже из ленты (feedFillGaps, coverage.feed.gaps).
// В ветку data VPS ничего не пишет. Код берётся из клона репозитория (обновляет только install.sh).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJson, writeJson, readJsonGz, writeJsonGz, addDaysIso, SEC_UA } from '../lib/util.mjs';
import { fetchDayIndex, dayIndexUrls, uniqueFilings, edgarBase, SHARD_VERSION, PARSER_REV } from '../lib/edgar.mjs';
import { fullIndexUrl } from '../lib/fpi.mjs';
import { FEED, loadFeed, reconcile, mergeFeedRows, feedFormUsable, feedFormStale, feedDay } from '../lib/feed.mjs';
import { coverageEntry } from '../lib/livecal.mjs';
import { nyWall, nyToMs } from '../lib/nytime.mjs';
import { isSecClosed, isMarketClosed } from '../lib/calendar.mjs';
import { fetchBars, applyBars, applyLows, barsFrom, LOWS_BACK_DAYS } from '../lib/bars.mjs';
import { OPENS_BENCH, readOpens, opensOf } from '../lib/opens.mjs';
import { readPriceCache } from '../lib/prices.mjs';
import { BOT_SPLIT_FILE, attachBotSplitFile } from '../lib/botsplit.mjs';
import { D0FILL, benchLack, couldList, fillD0FromTiingo, d0FillNote, fillD0FromQuotes, quoteFillNote, quoteVsBar, applyD0Lows } from '../lib/d0fill.mjs';
import { MASSIVE, massiveListKey, massiveSource, massiveFill, massiveNote } from '../lib/massive.mjs';
import { prevMarketDay, prevSecDay } from '../lib/intraday.mjs';

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[morning]', ...a);

// ---------- параметры ----------
export function parseArgs(argv, env = process.env) {
  const val = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  const flag = n => argv.includes(n);
  const state = resolve(val('--state', env.MORNING_STATE || '/var/lib/insider840-morning'));
  return {
    state, data: resolve(val('--data', join(state, 'repo'))), site: resolve(val('--site', join(state, 'site'))),
    date: val('--date', null), until: val('--until', '23:30'), interval: Number(val('--interval', '120')),
    once: flag('--once'), dry: flag('--dry-run'), noLetter: flag('--no-letter'), noSync: flag('--no-sync'), noLive: flag('--no-live'),
    noIndexCheck: flag('--no-index-check'), noFeed: flag('--no-feed'), noD0Wait: flag('--no-d0-wait'),
    feedDir: resolve(val('--feed-dir', env.FEED_DIR || '/var/lib/insider840-feed')),
    repoUrl: env.DATA_REPO_URL || 'https://github.com/ML371KL/temp-zero-inode-840.git',
    workerUrl: (env.PAPER_URL || 'https://radar840-quotes.financehub.workers.dev').replace(/\/$/, ''),
    // страница панели (список ежедневной сборки GitHub): дозапрос бара D0 не отправляет список после того, как GitHub собрал свой
    pagesUrl: (env.PAGES_URL || 'https://ml371kl.github.io/temp-zero-inode-840').replace(/\/$/, ''),
    token: env.PAPER_TOKEN || '',
    // сводка бота ib840 «что дал каждый контур» (scripts/lib/botsplit.mjs): прикладывается к списку при отправке в воркер
    botSplit: val('--bot-split', env.BOT_SPLIT_FILE || process.env.BOT_SPLIT_FILE || BOT_SPLIT_FILE),
    // запасной источник бара D0 (lib/d0fill.mjs): без токена шаг не работает, сборка — как до правки
    tiingoToken: env.TIINGO_TOKEN || '',
    tiingoUrl: (env.TIINGO_URL || D0FILL.base).replace(/\/$/, ''),
    // последний запасной источник (lib/massive.mjs): работает, только когда включён (MASSIVE_LIST=1) и есть ключ
    massiveKey: massiveListKey(env, log), massiveUrl: env.MASSIVE_URL || MASSIVE.base,
    letters: !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
    env,
  };
}

// ---------- процессы ----------
function run(cmd, args, { cwd, env, label }) {
  return new Promise(resolveP => {
    const p = spawn(cmd, args, { cwd, env, stdio: 'inherit' });
    p.on('error', e => { log(`${label}: не запустился — ${e.message}`); resolveP(127); });
    p.on('close', code => resolveP(code ?? 1));
  });
}
// День D0 списка = день подачи, если биржа в этот день торговала. Календарь D0 берётся по SPY, а у ветки data в 22:03 ET ряды только до D−1: пока бар D у SPY не
// догружен, цена ≥$5 и оборот считались бы на день раньше, чем в проверке стратегии. Биржа не торговала (Страстная пятница) — D0 законно раньше D.
export function d0Verdict(plan, day, lastChance = false) {
  if (plan?.d0 === day || isMarketClosed(day)) return { ok: true };
  const why = tail => `бар D0 списка — ${plan?.d0 ?? 'нет'}, а день подачи ${day}: бары SPY не догружены, цена и оборот ${tail} на день раньше`;
  return lastChance ? { ok: true, warn: `СПИСОК ПО ЦЕНАМ ПРОШЛОГО ДНЯ — ${why('считаются')} (бара SPY нет ни в ряду Yahoo, ни из запасных источников)` } : { ok: false, why: why('считались бы') };
}
const node = (script, args, o) => run(process.execPath, ['--max-old-space-size=3072', join(CODE, script), ...args], { cwd: CODE, label: script, ...o });

// ---------- шаги ----------
// Есть ли дневной индекс SEC за day: index.ГГГГММДД.json (с 07.12.2026), иначе form.ГГГГММДД.idx (lib/edgar.mjs, dayIndexUrls). true — есть,
// false — нет ни того, ни другого (403/404 хранилища), null — SEC не ответила определённо (.idx спрашиваем, только если .json точно нет).
async function headStatus(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', headers: { 'User-Agent': SEC_UA }, signal: AbortSignal.timeout(20000) });
    if (r.status === 200) return true;
    if (r.status === 404 || r.status === 403) return false;       // SEC отвечает 403 на то, чего нет
    return null;
  } catch { return null; }
}
export async function indexAvailable(day) {
  const urls = dayIndexUrls(day);
  const json = await headStatus(urls.json);
  // SEC не ответила определённо — второй адрес не спрашиваем: это та же SEC, а проба на последней попытке ограничена по времени
  if (json !== false) return json;
  return headStatus(urls.idx);
}
// До tries проб подряд, пока SEC не ответит определённо (есть индекс / нет индекса); null — не ответила ни разу
export async function indexProbe(day, tries = 1) {
  let av = null;
  for (let i = 0; i < tries; i++) {
    av = await indexAvailable(day);
    if (av !== null) break;
    if (i + 1 < tries) await sleep(Number(process.env.POLITE_BACKOFF_MS) || 3000);   // переменная самотестов сжимает и эту паузу
  }
  return av;
}
// Запасной источник дня — квартальный full-index SEC (задание 09.12.2026, В5; тот же, что у сборки GitHub: live.mjs --full-index-fallback,
// lib/edgar.mjs fetchDayIndex). Квартальный файл 3–6 МБ, попытки идут каждые две минуты, поэтому он трогается только когда дневных файлов
// нет, и сначала — дешёвым HEAD: файл обновлён не раньше FULL_FRESH_AT по Нью-Йорку дня D (SEC обновляет его ≈ 22:09 ET, формы 4 дня
// принимаются до 22:00) — значит, день в нём уже может быть. Тогда шаг форм идёт с --full-index-fallback; день в файле live.mjs проверяет
// сам (шапка «Last Data Received» не раньше дня). Версию файла (Last-Modified), с которой день не собрался, второй раз не качаем.
// В будни с дневным индексом квартальный файл не запрашивается вовсе.
export const FULL_FRESH_AT = '22:00';
// Раньше этого часа по Нью-Йорку дня D квартальный файл не спрашиваем даже HEAD: дневной индекс обычно выходит после 22:03, а квартальный
// путь нужен, только когда дневного явно нет (ревью #36, п. 6: было 22:10 — пробы в обычный вечер, пока дневной ещё не вышел)
export const FULL_CHECK_FROM = '22:30';
export async function fullIndexFresh(day) {
  const [y, m] = day.split('-');
  try {
    const r = await fetch(fullIndexUrl(edgarBase(), y, Math.ceil(Number(m) / 3)), { method: 'HEAD', headers: { 'User-Agent': SEC_UA }, signal: AbortSignal.timeout(20000) });
    if (r.status !== 200) return { fresh: false, why: `HTTP ${r.status}` };
    const lm = r.headers.get('last-modified'), ms = lm ? Date.parse(lm) : NaN;
    if (!Number.isFinite(ms)) return { fresh: false, why: 'нет Last-Modified' };
    const at = nyWall(ms).slice(0, 16);
    return { fresh: ms >= nyToMs(`${day}T${FULL_FRESH_AT}`), at, lm };
  } catch (e) { return { fresh: false, why: e.message }; }
}

// Бюджет шага форм на последней попытке, минут: попытка начинается не раньше 23:28, предел юнита — 23:48, после форм ещё бары и расчёт
export const LAST_LIVE_BUDGET_MIN = 8;

async function git(args, o) { return run('git', args, { cwd: o.cwd, env: o.env, label: 'git ' + args[0] }); }
// Ветка data -> $STATE/repo (рабочее дерево = каталог data сборки). Репозиторий постоянный, поэтому ночная загрузка — только изменения;
// дерево каждый раз сбрасывается: предыдущая попытка могла дописать формы и бары.
async function syncData(opts) {
  const env = { ...process.env, HOME: opts.state, GIT_TERMINAL_PROMPT: '0' };
  mkdirSync(opts.data, { recursive: true });
  if (!existsSync(join(opts.data, '.git'))) {
    if (await git(['init', '-q', '.'], { cwd: opts.data, env })) return false;
    await git(['remote', 'add', 'origin', opts.repoUrl], { cwd: opts.data, env });
    await git(['config', 'gc.pruneExpire', 'now'], { cwd: opts.data, env });
  }
  if (await git(['fetch', '-q', '--depth', '1', '--no-tags', 'origin', 'data'], { cwd: opts.data, env })) return false;
  if (await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '-f', '--detach', 'FETCH_HEAD'], { cwd: opts.data, env })) return false;
  await git(['clean', '-fdq'], { cwd: opts.data, env });
  await git(['gc', '--auto', '-q'], { cwd: opts.data, env });
  return true;
}

// Итог шага live.mjs для дня day: state/live.json (lastDay, coverage[day] от сборщика подач) и код выхода. Индекс разобран не до day или не
// вышел — повтор; разобран частично (часть форм ждёт добора: сеть, лимит SEC) — повтор подберёт остаток, на последней попытке идём как есть.
export function liveVerdict(live, day, code, lastChance = false, nowMs = Date.now()) {
  const cov = live?.coverage?.[day] ?? null;
  if (code || !(live?.lastDay >= day)) return { ok: false, why: `формы разобраны не до ${day} (live.mjs код ${code}, lastDay=${live?.lastDay ?? '—'}${cov?.status ? ', ' + cov.status : ''})` };
  if (cov?.status === 'not-published' || cov?.status === 'holiday') return { ok: false, why: `индекс за ${day}: ${cov.status}` };
  if (cov?.status === 'partial' && !lastChance) {
    // Подача, по которой SEC раз за разом отвечает «нет файла» (и в журнале ленты её нет), скорее всего действительно снята: ждать её
    // до 23:30 незачем — список уходит с неполным покрытием (это видно в coverage), снятой её признает сборка через сутки. Но сдаёмся
    // только когда таких подач единицы и прошло достаточно времени: в ночь 06.11.2026 SEC минимум три минуты отвечала «нет файла» по
    // 31 подаче из 515, а с формами из журнала ленты проход занимает секунды — три попытки уложились бы в пять минут.
    const pend = Object.values(live?.pending?.[day] ?? {});
    const waitedMin = cov.at ? (nowMs - Date.parse(cov.at)) / 60e3 : 0;
    const gaveUp = pend.length > 0 && pend.length <= NO_FILE_MAX && waitedMin >= NO_FILE_WAIT_MIN && pend.every(p => (p.nf ?? 0) >= NO_FILE_TRIES);
    if (!gaveUp) return { ok: false, why: `индекс за ${day} разобран не полностью: ${cov.collected} из ${cov.indexed} форм, ждут добора ${cov.pending} (повтор)` };
    return { ok: true, partial: true, noFile: pend.length };
  }
  return { ok: true, partial: cov?.status === 'partial' };
}
// Шаг форм по квартальному файлу не удался — почему (ревью #36, п. 2). 'absent' — дня в файле нет (live.mjs записал «не опубликован»
// без ошибки загрузки или «праздник») или live.mjs до дня не дошёл: версию файла больше не качаем. 'retry' — файл не скачался (в
// coverage текст ошибки): та же версия ещё раз. 'collected' — день из файла разобран, формы добираются (partial): индекс и квартальный
// путь остаются, следующая попытка добирает отложенные формы; до правки любой неуспех считался «дня в файле нет», и недобор не
// добирался до последней попытки.
export function fullDayVerdict(live, day) {
  const cov = live?.coverage?.[day];
  if (cov?.status === 'holiday' || (cov?.status === 'not-published' && !cov.error)) return 'absent';
  if (live?.lastDay >= day) return 'collected';
  return cov?.error ? 'retry' : 'absent';
}
// Когда сборка перестаёт ждать подачу с ответом «нет файла» и идёт дальше с неполным покрытием: SEC ответила так не меньше
// NO_FILE_TRIES проходов подряд (nf в state.pending; сбой сети счёт обнуляет), таких подач не больше NO_FILE_MAX и с первого прохода
// индекса (coverage.at) прошло не меньше NO_FILE_WAIT_MIN минут. Иначе — ждём до последней попытки, как любой другой недобор.
export const NO_FILE_TRIES = 3, NO_FILE_MAX = 3, NO_FILE_WAIT_MIN = 25;

// ---------- лента на весь день ----------
const dataShard = opts => join(opts.data, 'trades', 'live.json.gz');
const readShard = opts => { const r = readJsonGz(dataShard(opts), null); return r && !Array.isArray(r) ? r : { v: SHARD_VERSION, trades: [], amend: [] }; };
const writeFeedState = (opts, day, info) => {
  const p = join(opts.data, 'state', 'feed.json');
  writeJson(p, { ...readJson(p, {}), [day]: info }, true);
};
// Индекс есть: подачи, которые лента видела в этот день, а в индексе их нет, — признак неполного индекса; их строки добавляются в шард.
// Подачи индекса, которых не видела лента, считаются (missing): слепые зоны ленты — до начала её работы, глубже трёх страниц, не дождались скачивания.
export async function reconcileStage(opts, day, { fetchIndex = fetchDayIndex } = {}) {
  const feed = loadFeed(opts.feedDir, day);
  if (!feed.seen.size && !feed.forms.size) { log('лента за день пуста (сборщик не работал?) — сверки нет'); return null; }
  const { entries } = await fetchIndex(day);
  const r = reconcile(feed, new Set(uniqueFilings(entries ?? []).map(e => e.acc)), day);
  let merged = 0;
  if (r.extra.length) {
    const shard = readShard(opts);
    merged = mergeFeedRows(shard, feed.forms, r.extra);
    writeJsonGz(dataShard(opts), shard);
    log(`ВНИМАНИЕ: лента видела ${r.extra.length} подач дня ${day}, которых нет в индексе, — строк добавлено ${merged}`);
  }
  const info = { seen: r.seen, parsed: r.parsed, indexed: r.indexed, extra: r.extra.length, extraAcc: r.extra.slice(0, 10), missing: r.missing, unparsed: r.unparsed.length, merged, from: FEED.from, at: new Date().toISOString() };
  writeFeedState(opts, day, info);
  log(`лента: видела ${r.seen} подач, разобрала ${r.parsed}; индекс ${r.indexed}; нет в индексе ${r.extra.length}; индексных, которых лента не видела, ${r.missing}`);
  return info;
}
// Индекса нет: весь список из ленты; пометка source: feed идёт в morning.json. Лента видела день целиком (feedDay) — формы дня разобраны: покрытие
// complete и lastDay, по ним справочник контура B берёт день из этой копии. Нет — покрытие «индекс не вышел», контур B назавтра молчит.
// То же, если в прошлых днях без индекса (gaps) лента видела не всё: lastDay перешагнул бы известную дыру.
export function feedFallback(opts, day, gaps = []) {
  const feed = loadFeed(opts.feedDir, day);
  const accs = [...feed.forms.values()].filter(f => f.filed === day).map(f => f.acc);
  const shard = readShard(opts);
  const merged = mergeFeedRows(shard, feed.forms, accs);
  writeJsonGz(dataShard(opts), shard);
  const r = reconcile(feed, new Set(), day), hole = gaps.find(g => g.why);
  const why = feedDay(opts.feedDir, day, PARSER_REV).why ?? (hole ? `дыра в прошлых днях — ${hole.day}: ${hole.why}` : null);
  const info = { ...(why ? { why } : {}), seen: r.seen, parsed: r.parsed, indexed: 0, extra: r.parsed, extraAcc: [], missing: 0, unparsed: r.unparsed.length, merged, from: FEED.from, source: 'feed', at: new Date().toISOString() };
  writeFeedState(opts, day, info);
  const lp = join(opts.data, 'state', 'live.json'), live = readJson(lp, {});
  writeJson(lp, { ...live, ...(why ? {} : { lastDay: day }), coverage: { ...(live.coverage ?? {}), [day]: { status: why ? 'not-published' : 'complete', indexed: 0, collected: r.parsed, pending: r.unparsed.length, at: info.at, source: 'feed' } } }, true);
  log(`список по ленте: подач ${r.parsed}, строк добавлено ${merged}, не скачано ${r.unparsed.length}; ${why ? `день не закрыт: ${why}` : 'лента видела день целиком — формы дня разобраны'}`);
  return info;
}
// Прошлые рабочие дни SEC (до GAP_DAYS перед day), за которые индекса так и нет: live.mjs помечает такой день «праздником» с ошибкой, и список
// вышел бы без его форм — повторы покупок и поправки 4/A выглядели бы новыми. Формы — из журнала ленты. Индекс главнее: день с индексом
// (indexed > 0) не трогается, а запись живёт до следующей загрузки ветки data. День раньше окна живого контура (from) — в квартальном датасете.
// Лента видела день не целиком — берётся, что есть, день partial с причиной. -> [{ day, forms, rows, why }]
export const GAP_DAYS = 5;
export function feedFillGaps(opts, day, say = log) {
  const lp = join(opts.data, 'state', 'live.json'), live = readJson(lp, {}), cov = live.coverage ?? {}, gaps = [];
  let shard = null;
  for (let d = prevSecDay(day), k = 0; k < GAP_DAYS && d >= (live.from ?? ''); d = prevSecDay(d), k++) {
    if (cov[d] ? cov[d].indexed > 0 || cov[d].source === 'feed' : !(d > live.lastDay)) continue;
    const { forms, unparsed, why } = feedDay(opts.feedDir, d, PARSER_REV, day);
    if (!forms.size && !why) { say(`${d}: индекса SEC нет, и в ленте за весь день ни одной подачи — SEC была закрыта`); continue; }
    const rows = mergeFeedRows(shard ??= readShard(opts), forms, forms.keys());
    cov[d] = { status: why ? 'partial' : 'complete', indexed: 0, collected: forms.size, pending: unparsed, at: new Date().toISOString(), source: 'feed', ...(why ? { error: `индекса SEC нет, лента день целиком не видела: ${why}` } : {}) };
    gaps.push({ day: d, forms: forms.size, rows, why });
    say(`${why ? 'ВНИМАНИЕ: ' : ''}${d}: индекса SEC нет — из журнала ленты подач ${forms.size}, строк добавлено ${rows}${why ? `; лента день целиком не видела: ${why}` : ''}`);
  }
  if (gaps.length) { writeJsonGz(dataShard(opts), shard); writeJson(lp, { ...live, coverage: cov }, true); }
  return gaps;
}

// Сколько подач дня лежит разобранными в журнале ленты
const feedHas = (opts, day) => (opts.noFeed ? 0 : [...loadFeed(opts.feedDir, day).forms.values()].filter(f => f.filed === day).length);
// Подачи индекса дня, которые live.mjs не смог скачать (ждут добора: сеть, лимит SEC, «нет файла»), берутся из журнала ленты, где они
// уже разобраны тем же разбором: строки вливаются в шард, подача снимается с добора, покрытие дня пересчитывается (fromFeed — сколько
// подач взято из ленты). До 11.2026 из ленты брались только подачи, которых НЕТ в индексе; в ночь 06.11.2026 сервер потерял 31 подачу
// индекса, хотя 514 из 515 лежали в журнале ленты (аудит форм 17.11.2026, находка 3). Возвращает число взятых подач.
// Берётся только запись, годная и как первый источник (feedFormUsable: та же ревизия разбора, файл скачан целиком): оборванная или
// разобранная старым разбором запись сняла бы подачу с добора без строк или с другими строками, а день стал бы «полным». На последней
// попытке (lastChance) строки целой записи другой ревизии всё же вливаются — это лучше, чем список без них, — но подача остаётся в
// доборе и день неполным.
export function feedFillPending(opts, day, { lastChance = false } = {}) {
  const lp = join(opts.data, 'state', 'live.json'), live = readJson(lp, {});
  const pend = live.pending?.[day];
  if (!pend || !Object.keys(pend).length) return 0;
  const feed = loadFeed(opts.feedDir, day);
  const accs = Object.keys(pend).filter(a => feedFormUsable(feed.forms.get(a), day, PARSER_REV));
  const stale = lastChance ? Object.keys(pend).filter(a => !accs.includes(a) && feedFormStale(feed.forms.get(a), day)) : [];
  if (!accs.length && !stale.length) return 0;
  const shard = readShard(opts);
  mergeFeedRows(shard, feed.forms, [...accs, ...stale]);
  writeJsonGz(dataShard(opts), shard);
  if (stale.length) log(`последняя попытка: строки ${stale.length} подач взяты из журнала ленты в разборе другой ревизии — подачи остаются в доборе`);
  if (!accs.length) return 0;
  for (const a of accs) delete pend[a];
  const c = live.coverage?.[day] ?? {};
  const left = Object.keys(pend).length;
  live.coverage = { ...(live.coverage ?? {}), [day]: { ...c, ...coverageEntry({ indexed: c.indexed ?? 0, collected: (c.collected ?? 0) + accs.length, pending: left, gone: c.gone ?? 0, at: c.at, error: left ? c.error : null }),
    fromFeed: (c.fromFeed ?? 0) + accs.length } };
  if (!left) { delete live.pending[day]; delete live.coverage[day].error; if (!Object.keys(live.pending).length) delete live.pending; }
  writeJson(lp, live, true);
  return accs.length;
}

const lastBar = (data, t) => { const s = readPriceCache(data, t); return s?.length ? s[s.length - 1][0] : null; };
// Торговый день перед d0 — по ряду SPY копии данных; бара d0 у самого SPY ещё нет (шаг бенчмарков) — по календарю биржи
export const prevTradingDay = (data, d0) => { const s = readPriceCache(data, 'SPY') ?? []; const i = s.findIndex(x => x[0] === d0); return i > 0 ? s[i - 1][0] : prevMarketDay(d0); };
const hasBarOn = (data, sym, iso) => (readPriceCache(data, sym) ?? []).some(x => x[0] === iso);
// Запасной бар D0 (lib/d0fill.mjs): бумаги дня, которым Yahoo ответил рядом без бара D0, — слой 1, котировка из меты того же ответа (got —
// ответы прохода), без запросов; что не закрыто — слой 2, Tiingo. Тот же шаг делает сборка GitHub (scripts/prices.mjs): иначе бумага была
// бы только в одном списке, и бот счёл бы это расхождением. lowsNeed — бумаги со сделкой в день D0: им минимум дня D0 из того же источника
// пишется в слой lows (гейт «скидка к рынку»). Сбой шага списка не роняет: бумаги остаются «без цены», как до правки (ревью 1, находка 8).
// quiet — строка о котировке только когда бар взят (в кругах дозапроса иначе каждые 2 минуты одно и то же); tiingo: false — только слой 1.
// -> взятые тикеры
async function fallbackD0(opts, ctx, got, syms, d0, where, { lowsNeed = new Set(), quiet = false, tiingo = true } = {}) {
  if (!syms.length) return [];
  const filled = [];
  try {
    const prev = prevTradingDay(opts.data, d0);
    const q = fillD0FromQuotes(opts.data, got, syms, d0, prev);
    if (!quiet || q.filled.length) log(`${where}: ${quoteFillNote(q, syms.length)}`);
    if (q.filled.length) ctx.d0Quote = [...new Set([...(ctx.d0Quote ?? []), ...q.filled])];
    filled.push(...q.filled);
    const lowsQ = applyD0Lows(opts.data, d0, prev, q.lows, lowsNeed);
    const t = await tiingoD0(opts, ctx, tiingo ? syms.filter(sym => !q.filled.includes(sym)) : [], d0, prev, where);
    filled.push(...t.filled);
    const lowsT = applyD0Lows(opts.data, d0, prev, t.lows, lowsNeed);
    if (lowsQ + lowsT) log(`${where}: минимум дня D0 из запасного источника записан у ${lowsQ + lowsT} бумаг (гейт «скидка к рынку»)`);
  } catch (e) {
    // сбой виден не только в журнале: отметка «собрано» получает d0FallbackError (повторное ревью 1, б)
    ctx.d0FallbackError = `${where}: ${e.message}`;
    log(`${where}: запасной бар D0 — сбой шага (${e.message}); бумаги без бара остаются «без цены»`);
  }
  return filled;
}
// Слой 2: Tiingo. Бумагу, по которой решение уже есть (бар взят, Tiingo отказал, в список она не попадёт, она за лимитом вызова), второй
// раз за ночь не спрашиваем: дневные цены у Tiingo готовы к 20:00 ET; в круге дозапроса переспрашиваются только сорвавшиеся (сеть, 5xx).
// Бумаги сверх лимита вызова (ранг 21+) — решены на ночь: у сборки GitHub их тоже никто не спросит, а сервер, получивший бар, которого
// у более поздней сборки GitHub нет, дал бы у бота красное (повторное ревью 1, а). Выключатель Tiingo (429, 401/403, сбои сети подряд,
// срок вызова — lib/d0fill.mjs) действует до конца ночи. SPY и IWM, которых не спросили («сверить не с чем» — в ряду нет и бара накануне),
// решёнными не считаются: запроса не было, а бар накануне может прийти со следующим ответом Yahoo (ревью #43, п. 3).
async function tiingoD0(opts, ctx, syms, d0, prev, where) {
  const none = { filled: [], lows: {} };
  const done = (ctx.tiingoDone ??= new Set());
  const ask = syms.filter(sym => !done.has(sym));
  if (!opts.tiingoToken || ctx.tiingoOff || !ask.length) return none;
  const r = await fillD0FromTiingo(opts.data, ask, d0, prev, { token: opts.tiingoToken, base: opts.tiingoUrl,
    ...(opts.tiingoFetch ? { fetchImpl: opts.tiingoFetch, pauseMs: 0 } : {}), ...(opts.tiingoP ? { p: opts.tiingoP } : {}) });
  log(`${where}: ${d0FillNote(r, ask.length)}`);
  for (const sym of [...r.filled, ...Object.keys(r.rejected), ...Object.keys(r.skipped).filter(x => !OPENS_BENCH.includes(x)), ...r.deferred]) done.add(sym);
  // Сбои копятся за ночь: бенчмарки переспрашивает каждая попытка, а двум бумагам до netFailOff сбоев подряд в одном вызове не дойти
  ctx.tiingoFails = (ctx.tiingoFails ?? 0) + Object.keys(r.failed).length;
  const off = r.off ?? (ctx.tiingoFails >= D0FILL.nightFailOff ? `${ctx.tiingoFails} сбоев запроса за ночь` : null);
  if (off) { ctx.tiingoOff = off; log(`${where}: Tiingo до конца ночи не спрашиваю — ${off}`); }
  if (r.filled.length) ctx.d0Tiingo = [...new Set([...(ctx.d0Tiingo ?? []), ...r.filled])];
  return r;
}
// Слой 3: сводки рынка Massive (lib/massive.mjs) — бумагам syms все пропущенные дни по day: тем, у кого после котировки и Tiingo нет бара day, и
// дыры, общие для min бумаг и больше (Yahoo отдал свежий день, а вчерашний пуст). Тот же шаг и с теми же порогами — у сборки GitHub
// (scripts/prices.mjs). За вызов — не больше пяти запросов и D0FILL.budgetMs, как у Tiingo; дни держатся в памяти до конца ночи, поэтому круги
// дозапроса лишних запросов не делают. lows — потребности в минимумах дня { тикер формы: [даты сделок] }; also — бумаги прошлых дней подачи
// (plan.papers): полученные дни добираются и им, без своих запросов. -> тикеры syms, которым бар добран
async function massiveDays(opts, ctx, syms, day, where, { min = MASSIVE.listMin, lows = {}, also = [] } = {}) {
  if (!opts.massiveKey) return [];
  try {
    ctx.massive ??= massiveSource({ key: opts.massiveKey, base: opts.massiveUrl });
    const r = await massiveFill(opts.data, ctx.massive, { syms, upTo: day, must: syms.filter(sym => !hasBarOn(opts.data, sym, day)), also, min, lowsNeed: d => d0TradeSyms(lows, d) });
    if (!r) return [];
    log(`${where}: ${massiveNote(r)}`);
    const filled = syms.filter(sym => r.filled[sym]);
    if (filled.length) ctx.d0Massive = [...new Set([...(ctx.d0Massive ?? []), ...filled])];
    return filled;
  } catch (e) {
    ctx.d0FallbackError = `${where}: ${e.message}`;
    log(`${where}: бары Massive — сбой шага (${e.message}); бумаги без бара остаются «без цены»`);
    return [];
  }
}
// Бумаги со сделкой в день d0 — из потребностей в минимумах дня { тикер формы: [даты сделок] }
const d0TradeSyms = (needs, d0) => new Set(Object.entries(needs ?? {}).filter(([, ds]) => ds?.includes(d0)).map(([sym]) => sym));
// Дата не позже cap: у перекачиваемого ряда запрос должен начинаться с перекрытием до дня cap, даже если кэш ушёл дальше него
const notAfter = (iso, cap) => (iso && cap && iso > cap ? cap : iso);
// Бумаги, чей ответ источника кончился раньше копии данных (applyBars, stat.tail): их последние бары оставлены из ветки data — их записал
// прогон GitHub после закрытия, стык с ответом сверен (cachedTail), — а не стёрты. До 20.11.2026 такой ответ стирал бар D0, и бумага
// выпадала из списка «без цены» (IRTC, MTDR). Перекачанными они не считаются: повтор попытки попросит их снова.
const tailNote = syms => `ответ источника кончается раньше данных у ${syms.length} бумаг (${syms.slice(0, 8).join(', ')}${syms.length > 8 ? '…' : ''}) — их последние бары оставлены из ветки data (стык с ответом сверен)`;
// Потребности в открытиях { тикер: [даты подач] } из двух источников: даты одной бумаги объединяются, а не замещаются — бумага может
// стоять и во вчерашнем списке (перекачка дня входа D0), и в более раннем дне без открытия
export function unionNeeds(a = {}, b = {}) {
  const out = {};
  for (const src of [a, b]) for (const [sym, dates] of Object.entries(src)) out[sym] = [...new Set([...(out[sym] ?? []), ...dates])].sort();
  return out;
}

// Одна попытка. Возвращает { ok, why?, retry? }. ctx.stage хранит завершённые шаги между попытками.
// Отправка списка в воркер. К тексту прикладывается сводка бота ib840 «что дал каждый контур» (блок bot для страницы,
// scripts/lib/botsplit.mjs): файл списка на диске остаётся как есть, блок добавляется только в отправляемый текст.
// Не приложилась — список уходит без неё. Воркер не принял список с блоком (предел размера, проверка полей) — тут же
// повтор без блока: список важнее сводки. { ok } или { ok: false, why }.
export async function sendMorning(opts, disk) {
  const bs = attachBotSplitFile(disk, opts.botSplit);
  log(bs.note);
  for (const body of bs.attached ? [bs.text, disk] : [disk]) {
    const last = body === disk;
    try {
      const r = await fetch(`${opts.workerUrl}/morning`, { method: 'PUT', body, headers: { Authorization: `Bearer ${opts.token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (r.status === 409) { log('воркер хранит версию новее — наша не принята (это не сбой)'); return { ok: true, stale: true }; }
      else if (!r.ok && !last && (r.status === 400 || r.status === 413)) { log(`воркер не принял список со сводкой бота (HTTP ${r.status}) — отправляю без неё`); continue; }
      else if (!r.ok) return { ok: false, why: `воркер /morning: HTTP ${r.status} ${(await r.text()).slice(0, 200)}` };
      else log('отправлено в воркер:', (await r.text()).slice(0, 200));
    } catch (e) { return { ok: false, why: `воркер /morning: ${e.message}` }; }
    break;
  }
  return { ok: true };
}

export async function attempt(opts, day, ctx) {
  const env = { ...process.env, ...opts.env, MORNING_SENDER: 'vps', MORNING_URL: opts.workerUrl };
  const st = ctx.stage;
  const fail = why => { log('✗', why); return { ok: false, why }; };

  if (!opts.noIndexCheck && !st.index) {
    // На последней попытке один таймаут ничего не решает: до трёх проб, прежде чем считать, что SEC не отвечает
    let av = await indexProbe(day, ctx.lastChance ? 3 : 1);
    if (av === false && !isSecClosed(day) && Date.now() >= nyToMs(`${day}T${FULL_CHECK_FROM}`)) {
      // дневных файлов нет (с 08.12.2026 SEC закрывала их на дни): квартальный индекс, если он уже обновлён за день и эту его версию ещё
      // не пробовали
      const fr = await fullIndexFresh(day);
      if (fr.fresh && fr.lm !== ctx.fullTried) {
        ctx.full = true; ctx.fullLm = fr.lm; av = true;
        log(`дневного индекса за ${day} нет — квартальный индекс обновлён ${fr.at} ET: формы дня — по нему`);
      } else log(`дневного индекса за ${day} нет, квартальный ${fr.fresh ? `(${fr.at} ET) уже пробовали — дня в нём нет` : `ещё не обновлён${fr.at ? ` (${fr.at} ET)` : fr.why ? ` (${fr.why})` : ''}`}`);
    }
    if (av === false && !ctx.lastChance) return fail(`индекс EDGAR за ${day} ещё не опубликован`);
    if (av !== true && ctx.lastChance) {
      // До последней попытки ждём индекс. На последней, если лента накопила подачи дня, — список по ленте: хуже индекса, но лучше тишины.
      // То же, когда SEC не отвечает вовсе (av === null: сбой сети, как 16.11.2026): формы дня уже лежат разобранными в журнале ленты,
      // а шаг форм на последней попытке только съел бы оставшееся время (аудит форм 17.11.2026, находка 5).
      const have = feedHas(opts, day);
      if (av === false && !have) return fail(`индекса EDGAR за ${day} нет, а лента не накопила подач дня — собрать нечем`);
      if (have) {
        ctx.source = 'feed';
        ctx.feedWhy = av === false ? 'индекс EDGAR за день не вышел' : 'SEC не отвечала';
        log(`${av === false ? `индекса за ${day} нет` : 'SEC не отвечает'} — список по ленте (${have} подач)`);
      }
    }
    // Проба повторяется в каждой попытке, пока индекс не подтверждён: SEC не ответила (av === null) — шаг форм всё равно пробуем, но
    // на последней попытке решение «по ленте» должно приниматься здесь, а не после ещё одного прогона live.mjs (минуты ожидания при
    // пределе юнита 23:48). До 11.2026 шаг помечался пройденным при любом ответе, и эта ветка в боевом сценарии не срабатывала.
    if (av === true || ctx.lastChance) st.index = true;
  }
  if (!opts.noSync && !st.sync) {
    log('ветка data: загрузка…');
    if (!(await syncData(opts))) return fail('не удалось получить ветку data');
    st.sync = true;
  }
  if (!opts.noLive && !st.live && ctx.source !== 'feed') {
    log(`формы дня ${day} (live.mjs)…`);
    // Фоновое перечитывание окна (рост PARSER_REV) здесь не нужно: копия data каждый прогон свежая, прогресс всё равно пропадёт,
    // а список ждёт. Окно перечитывают прогоны на GitHub без нового дня.
    // --feed-dir: формы, уже разобранные лентой тем же разбором, берутся из её журнала, качаются только недостающие
    // Последняя попытка: шаг форм не должен съесть время до предела юнита (23:48) — короткий бюджет и один повтор запроса; что не
    // успело, уходит в недобор (день partial) или заменяется списком по ленте ниже
    const budget = ctx.lastChance ? ['--time-budget-min', String(LAST_LIVE_BUDGET_MIN), '--retries', '1'] : ['--time-budget-min', '25'];
    const code = await node('scripts/live.mjs', ['--data', opts.data, ...budget, '--reread-budget-min', '0', ...(opts.noFeed ? [] : ['--feed-dir', opts.feedDir]),
      ...(ctx.full ? ['--full-index-fallback'] : [])], { env });
    // Подачи индекса, которые не скачались, — из журнала ленты (там они уже разобраны)
    if (!opts.noFeed) {
      try { const n = feedFillPending(opts, day, { lastChance: ctx.lastChance }); if (n) log(`из журнала ленты взято ${n} подач индекса, которые не удалось скачать`); }
      catch (e) { log('журнал ленты: добор не удался (не критично):', e.message); }
    }
    const liveState = readJson(join(opts.data, 'state', 'live.json'), {});
    const v = liveVerdict(liveState, day, code, ctx.lastChance);
    if (!v.ok && ctx.full) {
      const fv = fullDayVerdict(liveState, day);
      // дня в квартальном файле нет: эту версию файла больше не качаем, ждём следующую или дневные файлы
      if (fv === 'absent') { ctx.fullTried = ctx.fullLm; ctx.full = false; st.index = false; }
      // файл не скачался: та же версия — в следующей попытке, после новой пробы дневных файлов
      else if (fv === 'retry') { ctx.full = false; st.index = false; }
      // день в файле был, формы добираются (partial) — ctx.full и st.index остаются: следующая попытка добирает отложенные формы
    }
    if (v.ok) {
      if (v.noFile) log(`по ${v.noFile} подачам индекса SEC раз за разом отвечает «нет файла» (не меньше ${NO_FILE_TRIES} проходов и ${NO_FILE_WAIT_MIN} минут), в журнале ленты их нет — идём дальше с неполным покрытием`);
      else if (v.partial) log('индекс разобран не полностью — последняя попытка, идём как есть (недобор виден в coverage)');
      st.live = true;
    } else if (ctx.lastChance && feedHas(opts, day)) {
      // Шаг форм не удался и на последней попытке (индекс не скачался, сбой сети посреди дня) — список по ленте вместо «НЕ СОБРАНО»
      ctx.source = 'feed';
      ctx.feedWhy = 'шаг форм не удался';
      log(`формы дня не собраны (${v.why}) — последняя попытка, список по ленте`);
    } else return fail(v.why);
  }
  // Лента на весь день: сверка с индексом (подачи, которых нет в индексе, добавляются) или, без индекса, весь список из ленты
  if (!st.feed && !opts.noFeed) {
    try { ctx.gaps = feedFillGaps(opts, day); }
    catch (e) { ctx.gaps = [{ day: 'прошлые дни', why: e.message }]; log('добор прошлых дней из ленты не удался:', e.message); }
    try {
      const info = ctx.source === 'feed' ? feedFallback(opts, day, ctx.gaps) : await reconcileStage(opts, day);
      if (info) ctx.feedInfo = info;
    } catch (e) { log('лента на весь день: сверка не удалась (не критично):', e.message); }
    if (ctx.gaps.length) writeFeedState(opts, day, { ...ctx.feedInfo, gaps: ctx.gaps });      // в morning.json — coverage.feed.gaps
    st.feed = true;
  }

  // Бары бенчмарков: по ним определяются D0 и день входа, по их открытию и закрытию считаются результаты вчерашних сделок к IWM и SPY.
  // Перекачиваются всегда, даже когда бар за D и открытия за D в копии данных есть: ветка data хранит то, что записал последний прогон
  // GitHub, а он мог идти до закрытия торгов (ночь 17→18.11.2026 — бары 17.11 по состоянию на 15:28). Сборка на сервере идёт после
  // закрытия. have — бары за D в копии уже лежат: если источник не ответил, на последней попытке идём с ними (как до правки), а не
  // остаёмся без списка. Пришедшее вливается сразу, даже если попытка на этом кончится: бар SPY, отданный при сбое IWM, следующая попытка может
  // уже не получить. Сбой запроса на последней попытке список не отменяет, если бар SPY за день есть или этой ночью источник ответил по обоим
  // (benchAnswered — как до 22.12.2026, когда шаг после первого ответа считался сделанным); пройденный шаг (benchPassed) повтором ради ряда IWM
  // список не держит (ревью #43, п. 2; второе ревью, п. 1 и 2). benchApart — список идёт только благодаря бару SPY, раньше его не было бы:
  // неполный такой список не отправляется (перед отправкой).
  if (!st.bench) {
    const store = readOpens(opts.data);
    // по копии данных до первого запроса ночи: бары, влитые прошлыми попытками, — не из ветки data
    const have = (ctx.benchHave ??= (lastBar(opts.data, 'SPY') ?? '') >= day && OPENS_BENCH.every(b => opensOf(store, b, day)));
    // дата начала — своя у каждого: SPY уже мог влиться, а ряд IWM, начатый после праздника с самого дня подачи, остался бы и без котировки
    const r = await fetchBars(opts.workerUrl, opts.token, OPENS_BENCH.map(sym => ({ sym, from: barsFrom(notAfter(lastBar(opts.data, sym), day), day) })));
    const failed = Object.keys(r.failed);
    const why = failed.length || r.limited ? `бары бенчмарков не получены: ${failed.map(s => `${s} (${r.failed[s]})`).join(', ') || 'лимит'}` : null;
    if (!why) ctx.benchAnswered = true;
    if (r.got.size) {
      const bs = applyBars(opts.data, r.got, { updated: day });
      log('бенчмарки:', JSON.stringify({ ...bs, tail: bs.tail.length }));
      if (bs.tail.length) log(tailNote(bs.tail));
    }
    // Yahoo ответил рядом без бара дня подачи и у бенчмарков (22.12.2026) — запасной бар тем же шагом, что у бумаг дня, до определения D0; на
    // последней попытке — и без ответа (остаётся Tiingo), как у бумаг дня. Попытка, которая из-за сбоя запроса кончится здесь же, Tiingo не
    // спрашивает: отказ 429 выключил бы его до конца ночи, а на последней попытке он нужен и SPY, и бумагам дня.
    await fallbackD0(opts, ctx, r.got, benchLack(opts.data, day), day, 'бенчмарки', { tiingo: !why || ctx.lastChance });
    if (!why || ctx.lastChance) await massiveDays(opts, ctx, OPENS_BENCH, day, 'бенчмарки', { min: 1 });
    // Шаг сделан, только когда бар дня подачи есть у обоих; нет — следующая попытка просит их заново (до 22.12.2026 шаг считался сделанным и
    // без бара, и повторы до --until падали на d0Verdict, не спрашивая SPY). Список ждёт только бара SPY — по нему D0; ряд IWM в строки
    // списка не входит, и без его бара список уходит.
    const lack = benchLack(opts.data, day);
    if (why && !ctx.benchPassed) {
      const before = have || ctx.benchAnswered;
      // именно бар, а не «ждать нечего»: в Страстную пятницу его и не будет, а какой бар SPY последний, без ответа источника не узнать
      if (!ctx.lastChance || (!before && !hasBarOn(opts.data, 'SPY', day))) return fail(why);
      ctx.benchApart = !before;
    }
    if (why) log(`ВНИМАНИЕ (${ctx.lastChance ? 'последняя попытка, ' : ''}идём как есть): ${why} — остаются ${have ? 'бары из ветки data, они могли быть записаны до закрытия торгов' : 'бары, полученные этой ночью раньше'}`);
    if (lack.includes('SPY') && !ctx.lastChance) return fail(`бара SPY за ${day} нет ни в ряду Yahoo, ни из запасных источников — D0 списка был бы на день раньше (повтор)`);
    st.bench = !lack.length;
    ctx.benchPassed = !lack.includes('SPY');
  }

  // Что докачать: бары D0 у бумаг дня и открытия дня входа у строк прошедших дней
  const planFile = join(opts.state, 'plan.json');
  mkdirSync(opts.site, { recursive: true });
  const common = ['--data', opts.data, '--site', opts.site, '--only-morning', '--builder', 'vps', ...(ctx.source === 'feed' ? ['--source', 'feed'] : [])];
  if (!st.bars) {
    // Проход 1 — бары D0 у бумаг дня. Если у прошедшего дня были бумаги без баров, их открытия видны только теперь: проход 2.
    for (let pass = 1; pass <= 2; pass++) {
      if (await node('scripts/compute.mjs', [...common, '--plan', planFile], { env })) return fail('compute (план докачки) завершился с ошибкой');
      const plan = readJson(planFile, { bars: {}, opens: {} });
      if (pass === 1) {
        const v = d0Verdict(plan, day, ctx.lastChance);
        if (!v.ok) return fail(v.why);
        if (v.warn) log('ВНИМАНИЕ (последняя попытка, идём как есть):', v.warn);
      }
      // Перекачка того, что в копии данных уже есть (plan.fresh): бар D0 бумаг дня и открытие с закрытием дня входа D0 у строк прошедших
      // дней. В обычную ночь последний прогон GitHub шёл до открытия рынка: бара D0 нет ни у кого, и всё это докачивается и так. После
      // прогона GitHub в торговые часы бар есть, но недозакрытый — сервер считал по нему цену, оборот, просадку и результаты вчерашних
      // сделок. Перекачка — только в первом проходе и только того, что в этом запуске ещё не перекачано (ctx.refreshed).
      // Ответ без бара D0 бар из копии данных не стирает (applyBars → mergeSeries, правило cachedTail): ночь 19→20.11.2026.
      const done = (ctx.refreshed ??= new Set());
      const freshBars = pass === 1 ? (plan.fresh?.bars ?? []).filter(sym => !done.has(sym)) : [];
      const freshOpens = pass === 1 ? Object.fromEntries(Object.entries(plan.fresh?.opens ?? {}).filter(([sym]) => !done.has(sym))) : {};
      const opensNeeds = unionNeeds(freshOpens, plan.opens);
      const names = [...new Set([...Object.keys(plan.bars), ...Object.keys(opensNeeds), ...freshBars])];
      const refresh = [...new Set([...freshBars, ...Object.keys(freshOpens)])];
      // Минимумы дня сделок из форм дня (plan.lows, ключ — тикер формы): тот же ответ источника цен, запрос должен начинаться за
      // неделю до первой даты сделки. Чаще всего это те же бумаги, что без бара D0; тикер формы, которого среди них нет, просится
      // отдельно и в кэш цен не пишется.
      const lowNeeds = plan.lows ?? {};
      const lowFrom = sym => (lowNeeds[sym]?.length ? addDaysIso([...lowNeeds[sym]].sort()[0], -LOWS_BACK_DAYS) : null);
      const early = (a, b) => (b && b < a ? b : a);
      // У перекачиваемой бумаги кэш кончается на D0 или позже: запрос начинается с перекрытием до D0, а не от последнего бара кэша
      const lastOf = sym => (plan.bars[sym] ? plan.bars[sym].last : notAfter(lastBar(opts.data, sym), plan.d0));
      const items = names.map(sym => ({ sym, from: early(barsFrom(lastOf(sym), day, opensNeeds[sym] ?? []), lowFrom(sym)) }));
      const lowOnly = Object.keys(lowNeeds).filter(sym => !names.includes(sym));
      for (const sym of lowOnly) items.push({ sym, from: lowFrom(sym) });
      if (items.length) {
        log(`докачка баров (проход ${pass}): ${items.length} бумаг (${Object.keys(plan.bars).length} без бара D0, ${Object.keys(plan.opens).length} с открытиями, ${Object.keys(lowNeeds).length} с минимумами дня, ${refresh.length} — перекачка бара, уже лежащего в данных)`);
        const r = await fetchBars(opts.workerUrl, opts.token, items);
        const stat = applyBars(opts.data, new Map([...r.got].filter(([sym]) => names.includes(sym))), { opensNeeds, updated: day });
        // Ответ без бара D0 (stat.tail) — бар не перекачан, а оставлен из ветки data: повтор попытки попросит его снова
        for (const sym of refresh) if (r.got.has(sym) && !stat.tail.includes(sym)) done.add(sym);
        const lowsAdded = applyLows(opts.data, r.got, lowNeeds);
        // Бумаги дня без бара D0 и после ответа: после отправки списка их переспросит waitD0 (с той же даты, с теми же минимумами
        // дня). Бумагу, которой у Yahoo нет вовсе (missing), ждать незачем. Что из этого всё же получило бар (проход 2), waitD0
        // увидит по копии данных.
        if (pass === 1) {
          const lack = Object.keys(plan.bars).filter(sym => !stat.missing.includes(sym));
          const from = Object.fromEntries(items.filter(x => lack.includes(x.sym)).map(x => [x.sym, x.from]));
          ctx.d0Wait = { d0: plan.d0, from, lows: Object.fromEntries(Object.entries(lowNeeds).filter(([sym]) => sym in from)) };
        }
        // Бумага, которой у Yahoo нет вовсе (missing), — не сбой: повтор ничего не даст. Сбой — когда воркер или Yahoo не ответили.
        // Минимумы дня у тикера формы, которого нет среди бумаг списка, необязательны: без них гейт работает по прежнему правилу.
        const transient = Object.keys(r.failed).filter(sym => names.includes(sym));
        log('бары:', JSON.stringify({ ...stat, missing: stat.missing.length, tail: stat.tail.length, transient: transient.length, limited: r.limited, lows: lowsAdded }));
        if (stat.tail.length) log(tailNote(stat.tail));
        if (transient.length && !ctx.lastChance) return fail(`бары не получены: ${transient.slice(0, 8).join(', ')}${transient.length > 8 ? '…' : ''}`);
        // Не перекачано — всё, чего нет в ответе: и то, по чему воркер ответил ошибкой, и то, до чего он не дошёл (после отказа по
        // лимиту fetchBars остальные пачки не шлёт и в failed их не пишет, а перекачиваемые бумаги стоят в конце запроса)
        const kept = refresh.filter(sym => !r.got.has(sym));
        if (kept.length && !ctx.lastChance) return fail(`бары не перекачаны (воркер ответил лимитом): ${kept.slice(0, 8).join(', ')}${kept.length > 8 ? '…' : ''}`);
        if (kept.length) log(`ВНИМАНИЕ (последняя попытка, идём как есть): бар не перекачан у ${kept.length} бумаг (${kept.slice(0, 8).join(', ')}${kept.length > 8 ? '…' : ''}) — у них остаётся бар из ветки data, он мог быть записан до закрытия торгов`);
        // Запасной бар D0 — после проверок сбоя: только бумагам, которым Yahoo ответил рядом без бара D0 (r.got), а не тем, по которым
        // воркер не ответил (их спросит повтор попытки); на последней попытке — всем (ревью 1, находка 2)
        if (pass === 1) {
          const lack = Object.keys(plan.bars).filter(sym => names.includes(sym) && (r.got.has(sym) || ctx.lastChance) && !hasBarOn(opts.data, sym, plan.d0));
          await fallbackD0(opts, ctx, r.got, lack, plan.d0, 'докачка', { lowsNeed: d0TradeSyms(lowNeeds, plan.d0) });
          await massiveDays(opts, ctx, [...Object.keys(plan.bars), ...(plan.fresh?.bars ?? [])].filter(sym => couldList(opts.data, sym)), plan.d0, 'докачка', { lows: lowNeeds, also: plan.papers });
          // проверка слоя 1 в обычную ночь: у бумаг с баром D0 в ответе котировка после закрытия должна совпадать с баром
          const qv = quoteVsBar(r.got, plan.d0);
          if (qv.total) log(`котировка Yahoo против бара D0: совпала у ${qv.total - qv.off.length} из ${qv.total}`
            + (qv.off.length ? `; цена расходится больше 0,5% у ${qv.off.slice(0, 5).map(([t, q, c]) => `${t} ${q} / ${c}`).join(', ')}` : '')
            + (qv.offVol.length ? `; объём расходится больше 5% у ${qv.offVol.slice(0, 5).map(([t, q, b]) => `${t} ${q} / ${b}`).join(', ')}` : ''));
        }
      }
      if (pass === 1 && !plan.opensPending) break;
      if (pass === 2) break;
    }
    st.bars = true;
  }

  if (!st.built) {
    if (await node('scripts/compute.mjs', common, { env })) return fail('compute завершился с ошибкой');
    const m = readJson(join(opts.site, 'data', 'morning.json'), null);
    if (!m || m.listFor !== day || m.builder !== 'vps') return fail(`morning.json не тот: listFor=${m?.listFor}, builder=${m?.builder}`);
    const d0 = m.days?.[0];
    log(`список за ${m.listFor}: бумаг от $10 млн ${d0?.rows.length ?? 0}, в основном ${d0?.rows.filter(x => x.main).length ?? 0}, без цены на D0 ${d0?.unpriced?.length ?? 0}`);
    ctx.summary = { listFor: m.listFor, rows: d0?.rows.length ?? 0, main: d0?.rows.filter(x => x.main).length ?? 0, unpriced: d0?.unpriced?.length ?? 0 };
    ctx.unpricedD0 = d0?.unpriced ?? [];           // для дозапроса бара D0: ждём только события, которым не хватило цены
    ctx.builtRows = rowsKey(m);
    st.built = true;
  }

  // Список, которого до 22.12.2026 не было бы (benchApart), отправляется только полным. Бот торгует пересечение: бумага, у которой цены нет на
  // сервере, а у GitHub есть, выпала бы из плана с красным «только в одном источнике»; без списка сервера бот берёт список GitHub целиком.
  // А когда список GitHub за день по ценам этого же дня уже на странице, свой не нужен и полным: без ответа источника у бумаги нет минимумов
  // дня сделки, ряд мог отстать на недели, и гейты снимают покупку молча — в «без цены» её нет (третье ревью #43, п. 1). Список GitHub по
  // ценам прошлого дня (D0 — по SPY, а бара SPY ему не досталось) не в счёт: наш лучше.
  // То же — когда бара SPY за день у сервера нет и список вышел по ценам прошлого дня, а GitHub цены дня получил (Massive включён или ответил только
  // ему): два списка бот пересёк бы, и из плана выпали бы все бумаги, которых сервер не оценил.
  const oldPrices = benchLack(opts.data, day).includes('SPY');
  if ((ctx.benchApart || oldPrices) && !st.published) {
    if (await githubBuilt(opts, day, fetch, { pricesOf: day }) === true) return fail(`${oldPrices ? `бара SPY за ${day} нет` : 'SPY и IWM этой ночью вместе не ответили'}, а список GitHub за день уже собран — бот берёт его целиком, свой не отправляю`);
  }
  if (ctx.benchApart && !st.published) {
    const holes = ctx.unpricedD0.filter(sym => couldList(opts.data, sym));
    if (holes.length) return fail(`SPY и IWM этой ночью вместе не ответили, а у ${holes.length} бумаг дня, которые могли войти в список, нет цены (${holes.slice(0, 8).join(', ')}${holes.length > 8 ? '…' : ''}) — неполный список не отправляю`);
  }

  if (!st.published && !opts.dry) {
    if (!opts.token) return fail('PAPER_TOKEN не задан: список некуда отправить');
    const sent = await sendMorning(opts, readFileSync(join(opts.site, 'data', 'morning.json'), 'utf8'));
    if (!sent.ok) return fail(sent.why);
    // 409: воркер хранит версию новее — наш список не лёг; дозапрос по этому признаку прекращает отправки
    ctx.sendStale = !!sent.stale;
    if (!sent.stale) ctx.sentRows = ctx.builtRows; // что лежит в воркере: дозапрос не отправляет тот же список второй раз
    st.published = true;
  }

  if (!st.letter && !opts.dry && !opts.noLetter && opts.letters) {
    const code = await node('scripts/notify.mjs', ['--data', opts.data, '--site', opts.site, '--sender', 'vps'], { env });
    if (code) return fail(`notify.mjs: код ${code} (письмо не доставлено, повтор)`);
    st.letter = true;
  }
  return { ok: true };
}

// ---------- дозапрос бара D0 ----------
// Yahoo бывает отвечает рядом без бара дня: у дорогой или малоторгуемой бумаги бар появляется позже (ночь на 14.11.2026 — BH-A), а
// 19.11 в 22:04–22:42 ET его не было у ~30 бумаг. Такая бумага уходит в unpriced и в список не попадает. Утром бот торгует пересечение
// списков сервера и GitHub, поэтому её не купит, даже если GitHub цену видел (жёлтое «поздняя цена»). Сборка не ждёт: список уходит
// сразу (в 22:20 ET по нему строится вечерний план бота). Потом события дня без бара D0 (ctx.d0Wait ∩ unpriced) переспрашиваются
// каждые --interval секунд. Пришёл бар — он вливается в копию данных, список пересобирается; если строки дня изменились, список
// отправляется в воркер заново (тот же attempt, остальные шаги уже пройдены). Утром бот берёт список заново и строит план по нему.
//
// Срок — ночная сборка GitHub, а не только --until. Бот (ibkr-bot-840, merge_lists) берёт за основу более позднюю сборку и решает,
// «поздняя ли цена», по времени сборок: бумага есть только у GitHub, а сервер собран раньше и отметил её без цены — жёлтое; сервер
// собран позже — красное расхождение и сбойный день. Поэтому повторная отправка разрешена, только пока список GitHub за день ещё не
// собран: до GITHUB_BUILD_UTC и пока на странице нет его списка за этот день (githubBuilt). Список сервера остаётся раньше GitHub.
// Не лечится: бар пришёл серверу дозапросом, а GitHub его не получил — у бота «только в одном источнике» (красное, код 8; сделки те
// же), это правка сверки в боте (docs/СБОРКА-НА-VPS.md, «Дозапрос бара D0»).
// Возвращает { rounds, arrived, left, sent, stopped } — для журнала и проверок.
export const GITHUB_BUILD_UTC = '03:25';     // внешний cron ежедневной сборки GitHub: 22:25 ET зимой, 23:25 ET летом
export const githubBuildMs = day => Date.parse(`${addDaysIso(day, 1)}T${GITHUB_BUILD_UTC}:00Z`);
// Строки дня D0 — то, по чему бот строит план; сравнение до и после пересборки решает, отправлять ли список заново
export const rowsKey = m => JSON.stringify(m?.days?.[0]?.rows ?? []);
// Тикеры, чьи строки дня различаются между двумя ключами rowsKey (строка появилась, пропала или изменилась)
export function changedTickers(aKey, bKey) {
  const map = k => new Map((JSON.parse(k ?? '[]') ?? []).map(x => [x?.t, JSON.stringify(x)]));
  const a = map(aKey), b = map(bKey);
  return [...new Set([...a.keys(), ...b.keys()])].filter(t => a.get(t) !== b.get(t));
}
// Почему дозапрос бара D0 после отправки не запускается (для строки журнала), или null — запускается
export function d0WaitOff(opts) {
  if (opts.once) return '--once';
  if (opts.noD0Wait) return '--no-d0-wait';
  if (opts.dry) return 'пробный прогон';
  if (opts.letters && !opts.noLetter) return 'письма идут с сервера (TELEGRAM_* в env): письмо уже ушло со списком без бумаги, уточнения «список изменён» не было бы';
  return null;
}
// Список GitHub за день уже на странице? true — да; false — нет; null — не узнать (сеть): тогда решает только время. pricesOf — годится
// только список с ценами не старше этого дня
export async function githubBuilt(opts, day, fetchImpl = fetch, { pricesOf = null } = {}) {
  try {
    // метка в адресе — мимо кэша CDN GitHub Pages (около 10 минут): после внеплановой сборки GitHub страница иначе отдавала бы старый список
    const r = await fetchImpl(`${opts.pagesUrl}/data/morning.json?t=${Date.now()}`, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const m = await r.json();
    return m?.builder === 'github' && typeof m.listFor === 'string' && m.listFor >= day && (!pricesOf || m.pricesAsOf >= pricesOf);
  } catch { return null; }
}

export async function waitD0(opts, day, ctx, deadlineMs, { sleepFn = sleep, nowFn = Date.now, onRebuilt = () => {}, pagesFetch = fetch } = {}) {
  const w = ctx.d0Wait, st = ctx.stage;
  const out = { rounds: 0, arrived: [], left: [], sent: 0, stopped: null };
  if (!w?.d0) return out;
  const hasD0 = sym => (readPriceCache(opts.data, sym) ?? []).some(x => x[0] === w.d0);
  const fmt = syms => `${syms.slice(0, 8).join(', ')}${syms.length > 8 ? '…' : ''}`;
  const unpriced = new Set(ctx.unpricedD0 ?? []);
  let left = Object.keys(w.from).filter(sym => unpriced.has(sym) && !hasD0(sym));
  if (!left.length) return out;
  if (ctx.sendStale) {
    out.left = left; out.stopped = 'worker';
    log(`без бара D0 у ${left.length} бумаг дня (${fmt(left)}), но воркер не принял и первую отправку (хранит список новее) — дозапрос не запускаю`);
    return out;
  }
  const until = nyWall(deadlineMs).slice(11, 16);
  if (nowFn() + opts.interval * 1000 >= deadlineMs) {
    out.left = left;
    log(`без бара D0 у ${left.length} бумаг дня (${fmt(left)}), а до ${until} ET (сборка GitHub или --until) дозапросить уже не успеть — они остаются «без цены»`);
    return out;
  }
  log(`без бара D0 у ${left.length} бумаг дня (${fmt(left)}): Yahoo ответил без него. Список уже отправлен; переспрашиваю каждые ${opts.interval} с до ${until} ET (до сборки GitHub) и отправлю список заново, если бар придёт`);
  let needBuild = false, needSend = false;
  // Срок проверяется и внутри круга: круг, начатый за секунды до срока, иначе запросил бы бары, пересобрал список и отправил его
  // на минуты позже сборки GitHub. После срока список не пересобирается и не отправляется.
  const pastDeadline = where => {
    if (nowFn() < deadlineMs) return false;
    out.stopped = 'deadline';
    log(`срок ${until} ET (сборка GitHub или --until) наступил ${where} — список больше не пересобираю и не отправляю`);
    return true;
  };
  while ((left.length || needBuild || needSend) && nowFn() + opts.interval * 1000 < deadlineMs) {
    await sleepFn(opts.interval * 1000);
    if (pastDeadline('до дозапроса')) break;
    out.rounds++;
    if (left.length) {
      const r = await fetchBars(opts.workerUrl, opts.token, left.map(sym => ({ sym, from: w.from[sym] })));
      const failed = left.filter(sym => r.failed[sym]);
      if (failed.length || r.limited) log(`дозапрос ${out.rounds}: источник цен не ответил по ${failed.length} бумагам${r.limited ? ' (лимит воркера)' : ''} — повторю`);
      const gone = left.filter(sym => r.got.has(sym) && !r.got.get(sym).series?.length);
      if (gone.length) log(`дозапрос ${out.rounds}: источник цен больше не знает ${fmt(gone)} — их не переспрашиваю`);
      for (const sym of gone) delete w.from[sym];
      const withBar = left.filter(sym => r.got.get(sym)?.series?.some(x => x[0] === w.d0));
      if (withBar.length) {
        const sub = new Map(withBar.map(sym => [sym, r.got.get(sym)]));
        applyBars(opts.data, sub, { updated: day });
        applyLows(opts.data, sub, Object.fromEntries(Object.entries(w.lows ?? {}).filter(([sym]) => withBar.includes(sym))));
      }
      // Yahoo снова ответил рядом без бара D0 — котировка того же ответа, затем Tiingo, в том же круге (lib/d0fill.mjs); бумаги, по которым
      // воркер не ответил, ждут следующего круга
      const noBar = left.filter(sym => r.got.has(sym) && !withBar.includes(sym) && !gone.includes(sym) && !hasD0(sym));
      withBar.push(...await fallbackD0(opts, ctx, r.got, noBar, w.d0, `дозапрос ${out.rounds}`, { lowsNeed: d0TradeSyms(w.lows, w.d0), quiet: true }));
      // и тем, кому бар D0 пришёл рядом: новый ответ с дырой на вчерашнем стёр добранный бар
      const fill = [...new Set([...withBar, ...noBar])].filter(sym => couldList(opts.data, sym));
      withBar.push(...(await massiveDays(opts, ctx, fill, w.d0, `дозапрос ${out.rounds}`, { lows: w.lows })).filter(sym => !withBar.includes(sym)));
      // пришло — то, что после вливания действительно лежит в копии данных (чтение кэша может срезать бар)
      const now = withBar.filter(hasD0);
      if (now.length) {
        out.arrived.push(...now);
        needBuild = true;
        log(`дозапрос ${out.rounds}: бар D0 пришёл у ${fmt(now)} — пересобираю список`);
      }
      left = left.filter(sym => !now.includes(sym) && !gone.includes(sym));
    }
    if (needBuild && pastDeadline('до пересборки')) break;
    if (needBuild) {
      // пересборка: только расчёт, без отправки. Индекс уже подтверждён (или список по ленте) — SEC второй раз не спрашиваем; бенчмарки
      // тоже: без бара IWM список уже ушёл, и сбой их запроса не должен держать пересборку.
      st.index = true; st.bench = true; st.built = false; st.published = true;
      const b = await attempt(opts, day, ctx);
      if (!b.ok) { log(`пересборка не удалась (${b.why}) — повтор через ${opts.interval} с`); continue; }
      needBuild = false;
      needSend = ctx.builtRows !== ctx.sentRows;
      if (!needSend) log('строки списка дня не изменились — заново не отправляю');
    }
    if (needSend && !opts.dry && pastDeadline('до отправки')) break;
    if (needSend) {
      if (opts.dry) { needSend = false; log('пробный прогон: список пересобран, не отправляю'); continue; }
      // время сборки GitHub отсекает срок (deadlineMs); страница — на случай сборки вне расписания (ручной прогон, бэкфил)
      if (await githubBuilt(opts, day, pagesFetch) === true) {
        out.stopped = 'github';
        log('список GitHub за день уже собран — заново не отправляю: сервер стал бы свежее GitHub, и бот иначе сверил бы списки');
        break;
      }
      st.published = false;
      const was = ctx.sentRows;
      const p = await attempt(opts, day, ctx);
      if (!p.ok) { log(`отправка не удалась (${p.why}) — повтор через ${opts.interval} с`); continue; }
      needSend = false;
      if (ctx.sendStale) {
        // 409: у воркера версия новее (список GitHub или ручная отправка) — наша не легла: это не отправка, и дальше отправлять незачем
        out.stopped = 'worker';
        log('воркер хранит список новее — повторная отправка не принята; дальше не отправляю');
        break;
      }
      out.sent++;
      // в отметке «собрано» — бумаги, чей бар пришёл позже и чьи строки списка изменились (бар бумаги ниже порогов строк не меняет)
      const changed = new Set(changedTickers(was, ctx.sentRows));
      ctx.d0Late = [...new Set([...(ctx.d0Late ?? []), ...out.arrived.filter(t => changed.has(t))])];
      onRebuilt();
      log(`список отправлен заново: без цены на D0 ${ctx.summary?.unpriced ?? '—'}, строки изменились у ${fmt(ctx.d0Late)}`);
    }
  }
  out.left = left;
  if (left.length && !out.stopped) log(`бар D0 так и не пришёл к ${until} ET у ${left.length} бумаг (${fmt(left)}) — они остаются «без цены»`);
  if ((needBuild || needSend) && (!out.stopped || out.stopped === 'deadline')) log(`ВНИМАНИЕ: бар D0 пришёл, но ${needBuild ? 'пересобрать' : 'отправить'} список до ${until} ET не удалось — в воркере прежний список`);
  return out;
}

// ---------- основной цикл ----------
// deps — для самотестов: срок и часы дозапроса бара D0 (у дня фикстуры, который в прошлом, срок иначе всегда истёк)
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const opts = parseArgs(argv, env);
  // самотесты: подставной Tiingo и его настройки (у боевого запуска deps пуст)
  if (deps.tiingoFetch) opts.tiingoFetch = deps.tiingoFetch;
  if (deps.tiingoP) opts.tiingoP = deps.tiingoP;
  mkdirSync(opts.state, { recursive: true });
  const nowMs = Date.now();
  const day = opts.date ?? nyWall(nowMs).slice(0, 10);
  if (isSecClosed(day) && !opts.date) { log(`${day}: SEC закрыта (выходной или федеральный праздник) — индекса не будет`); return 0; }
  const doneFile = join(opts.state, 'done', `${day}.json`);
  if (existsSync(doneFile) && !opts.dry) { log(`${day}: уже собрано — выходим`, readFileSync(doneFile, 'utf8').trim()); return 0; }
  const untilMs = nyToMs(`${day}T${opts.until}`) ?? nowMs;
  const ctx = { stage: {}, lastChance: false, summary: null };
  log(`день подачи ${day}, ${nyWall(nowMs).slice(11, 16)} ET, до ${opts.until} ET; письма с VPS: ${opts.letters && !opts.noLetter ? 'да' : 'нет'}`);
  for (let n = 1; ; n++) {
    ctx.lastChance = Date.now() + opts.interval * 1000 >= untilMs;
    log(`попытка ${n}${ctx.lastChance ? ' (последняя)' : ''}`);
    const r = await attempt(opts, day, ctx);
    if (r.ok) {
      const writeDone = () => {
        if (!opts.dry) writeJson(doneFile, { day, at: new Date().toISOString(), ...ctx.summary, ...(ctx.source === 'feed' ? { source: 'feed' } : {}), ...(ctx.d0Late?.length ? { d0Late: ctx.d0Late } : {}),
          ...(ctx.d0Quote?.length ? { d0Quote: ctx.d0Quote } : {}), ...(ctx.d0Tiingo?.length ? { d0Tiingo: ctx.d0Tiingo } : {}),
          ...(ctx.d0Massive?.length ? { d0Massive: ctx.d0Massive } : {}),
          ...(ctx.d0FallbackError ? { d0FallbackError: ctx.d0FallbackError } : {}) });
      };
      writeDone();
      // Дозапрос бара D0: список уже отправлен, отметка «собрано» стоит; бумаги без бара дня переспрашиваются до сборки GitHub
      // (не позже --until). Не в пробном прогоне (он висел бы до срока) и не когда письма идут с сервера: письмо уже ушло со
      // списком без бумаги, а сверка GitHub сравнивает свой список с тем, что лежит в воркере, — уточнения «список изменён» не было бы.
      const d0Off = d0WaitOff(opts);
      if (d0Off) log(`дозапрос бара D0 после отправки не запускается: ${d0Off}`);
      else {
        try {
          await waitD0(opts, day, ctx, deps.d0DeadlineMs ?? Math.min(untilMs, githubBuildMs(day)), { onRebuilt: writeDone, ...(deps.sleepFn ? { sleepFn: deps.sleepFn } : {}), ...(deps.nowFn ? { nowFn: deps.nowFn } : {}) });
        } catch (e) { log('дозапрос бара D0 оборвался (список уже отправлен, в воркере он есть):', e.message); }
        // сбой шага запасного бара в круге дозапроса без повторной отправки — отметка «собрано» тоже должна его знать
        if (ctx.d0FallbackError) writeDone();
      }
      const holes = (ctx.gaps ?? []).filter(g => g.why);
      if (holes.length) log(`СОБРАНО С ДЫРОЙ: индекса SEC нет, а лента видела не всё — ${holes.map(g => `${g.day} (${g.why})`).join(', ')}; повторы покупок и поправки 4/A могли выйти новыми`);
      // Список по ленте доставлен, но индекс не вышел — это тоже тревога (dash-alert): сторожу и владельцу нужно знать, что не так с EDGAR
      if (ctx.source === 'feed') { log(`СОБРАНО ПО ЛЕНТЕ: ${ctx.feedWhy ?? 'индекс EDGAR за день не получен'} — список мог выйти неполным`); return 1; }
      if (holes.length) return 1;
      log('готово');
      return 0;
    }
    if (opts.once || ctx.lastChance) { log(`НЕ СОБРАНО: ${r.why}`); return 1; }
    await sleep(opts.interval * 1000);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
