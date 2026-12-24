// Числа, даты и слова страницы. Десятичная запятая, настоящий минус, неразрывные пробелы: число не рвётся по строкам.
const NB = '\u00a0', MINUS = '−';
const ok = v => typeof v === 'number' && Number.isFinite(v);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const trunc = (s, n) => (String(s ?? '').length > n ? String(s).slice(0, n - 1).trimEnd() + '…' : String(s ?? ''));
// Знак для цвета. Ноль после округления — без цвета: «0,00%» зелёным читался бы как прибыль
export const cls = (v, digits = null) => {
  if (!ok(v)) return '';
  const r = digits === null ? v : Number(v.toFixed(digits));
  return r > 0 ? 'pos' : r < 0 ? 'neg' : '';
};
// Число с разрядами; ноль после округления — без минуса
export function fmtNum(v, digits = 0) {
  if (!ok(v)) return '—';
  const s = Math.abs(v).toFixed(digits), neg = v < 0 && Number(s) !== 0;
  const [i, f] = s.split('.');
  return (neg ? MINUS : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, NB) + (f ? ',' + f : '');
}
const plus = (v, digits) => (ok(v) && Number(v.toFixed(digits)) > 0 ? '+' : '');
export const fmtSgn = (v, digits = 2) => (ok(v) ? plus(v, digits) + fmtNum(v, digits) : '—');
export const fmtPct = (v, digits = 1) => (ok(v) ? plus(v * 100, digits) + fmtNum(v * 100, digits) + '%' : '—');
export const fmtShare = (v, digits = 0) => (ok(v) ? fmtNum(v * 100, digits) + '%' : '—');    // доля — без плюса
export const fmtPrice = v => (ok(v) ? fmtNum(v, v >= 1e5 ? 0 : 2) : '—');
export const fmtInt = v => (ok(v) ? fmtNum(Math.round(v)) : '—');
const trim = n => fmtNum(n, 2).replace(/,?0+$/, m => (m.startsWith(',') ? '' : m)).replace(/(,\d)0$/, '$1');
export function fmtMoney(v) {
  if (!ok(v)) return '—';
  const a = Math.abs(v), s = v < 0 ? MINUS : '';
  if (a >= 1e9) return `${s}$${trim(a / 1e9)}${NB}млрд`;
  if (a >= 999500) return `${s}$${trim(a / 1e6)}${NB}млн`;
  if (a >= 1e3) return `${s}$${fmtNum(a / 1e3)}${NB}тыс.`;
  return `${s}$${fmtNum(a)}`;
}
// Доллары счёта: до доллара, со знаком
export const fmtUsd = v => (ok(v) ? (Math.round(v) > 0 ? '+' : Math.round(v) < 0 ? MINUS : '') + '$' + fmtNum(Math.abs(v)) : '—');

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS_NOM = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
const DOW = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
const DOW_ACC = ['в воскресенье', 'в понедельник', 'во вторник', 'в среду', 'в четверг', 'в пятницу', 'в субботу'];
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const date = (iso, names) => {
  const m = DATE.exec(iso ?? '');
  if (!m) return '—';
  return Number(m[3]) + NB + names[Number(m[2]) - 1] + (m[1] === String(new Date().getFullYear()) ? '' : ' ' + m[1]);
};
export const fmtDate = iso => date(iso, MONTHS);           // 24 дек
export const fmtDateLong = iso => date(iso, MONTHS_GEN);   // 24 декабря
export const fmtDow = iso => DOW[new Date(iso + 'T00:00:00Z').getUTCDay()] ?? '';
export const fmtDowAcc = iso => DOW_ACC[new Date(iso + 'T00:00:00Z').getUTCDay()] ?? '';
export const monthRu = ym => { const [y, m] = String(ym).split('-'); return MONTHS_NOM[Number(m) - 1] ? `${MONTHS_NOM[Number(m) - 1]} ${y}` : String(ym); };
// 1 бумага, 2–4 бумаги, 5+ бумаг (и 11–14 — бумаг)
export const word = (n, one, few, many) => {
  const a = Math.abs(n) % 100, b = a % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
};
export const plural = (n, one, few, many) => fmtNum(n) + NB + word(n, one, few, many);
// Имена из форм EDGAR часто набраны прописными: «MICROCHIP TECHNOLOGY INC» → «Microchip Technology Inc». Короткие слова-сокращения не трогаются
const KEEP = new Set(['LLC', 'LP', 'LTD', 'PLC', 'NV', 'SA', 'AG', 'SE', 'II', 'III', 'IV', 'USA', 'US', 'LNG', 'REIT', 'ETF', 'AI', 'IT', 'TV', 'UK', 'CRH', 'JR', 'SR']);
export const nice = s => (/[a-zа-я]{2}/.test(s ?? '') ? String(s) : String(s ?? '').replace(/[A-Z][A-Z'’]+/g, w => (KEEP.has(w) ? w : w[0] + w.slice(1).toLowerCase())));
