// Раскладка радара: где стоит точка бумаги и куда ложится её подпись. Чистая функция без DOM — её проверяет scripts/pagetest.mjs.
//
// Расстояние от центра несёт смысл (скор или перевес к IWM) и не меняется. Угол смысла не несёт, поэтому им и разводим точки: у каждой
// свой сектор, соседние по списку — в разных концах. Подпись пробует четыре стороны, затем точка чуть сдвигается по кругу. Не нашлось
// места — остаётся точка без подписи: её название есть в подсказке и в таблице дня. Налезающих подписей не бывает ни при каком числе бумаг.
export const LABELS_MAX = 12;                 // с 2020 года в 95% дней бумаг со скором от 2 не больше двенадцати
const CHAR = 7.9, LINE = 16, GAP = 11, DOT = 8, TAU = 2 * Math.PI;
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const hit = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const dotBox = p => ({ x0: p.x - DOT, x1: p.x + DOT, y0: p.y - DOT, y1: p.y + DOT });
export function labelBox(p, side) {
  const w = p.t.length * CHAR + 2;
  if (side === 'right') return { x0: p.x + GAP, x1: p.x + GAP + w, y0: p.y - LINE / 2, y1: p.y + LINE / 2 };
  if (side === 'left') return { x0: p.x - GAP - w, x1: p.x - GAP, y0: p.y - LINE / 2, y1: p.y + LINE / 2 };
  const y = side === 'top' ? p.y - GAP - LINE + 1 : p.y + GAP - 1;
  return { x0: p.x - w / 2, x1: p.x + w / 2, y0: y, y1: y + LINE };
}
// pts — [{ t: тикер, r: расстояние от центра 0…1 }] по важности; size — поперечник радара в px; margin — сколько подписи можно вылезти за круг
export function layout(pts, size, margin = 26) {
  const n = pts.length, R = size / 2;
  if (!n) return [];
  let step = Math.max(1, Math.round(n * 0.382));
  while (gcd(step, n) !== 1) step++;
  const at = (r, a) => ({ x: R + Math.cos(a) * r * R, y: R + Math.sin(a) * r * R });
  const out = pts.map((p, i) => { const a = -0.95 + TAU * (((i * step) % n) / n); return { ...p, a, ...at(p.r, a), side: null }; }), labels = [];
  const inside = b => b.x0 >= -margin && b.x1 <= size + margin && b.y0 >= -6 && b.y1 <= size + 6;
  out.forEach((p, i) => {
    if (i >= LABELS_MAX) return;
    for (const d of [0, 0.1, -0.1, 0.2, -0.2, 0.32, -0.32, 0.45, -0.45]) {
      const q = { ...p, a: p.a + d, ...at(p.r, p.a + d) };
      const others = out.filter((_, j) => j !== i).map(dotBox);
      if (d && (others.some(b => hit(dotBox(q), b)) || labels.some(b => hit(dotBox(q), b)))) continue;
      const first = Math.cos(q.a) >= 0 ? ['right', 'left'] : ['left', 'right'], side = [...first, ...(Math.sin(q.a) < 0 ? ['top', 'bottom'] : ['bottom', 'top'])]
        .find(s => { const b = labelBox(q, s); return inside(b) && !labels.some(l => hit(b, l)) && !others.some(o => hit(b, o)); });
      if (side) { Object.assign(p, q, { side }); labels.push(labelBox(q, side)); return; }
    }
  });
  return out;
}
