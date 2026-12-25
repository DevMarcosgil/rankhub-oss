// public/field-sheet-rollout.js - how many sheets or rolls to order for an area or a run of walls. Pure. The browser calculator and the
// server test import this file. It does not price anything: the count is what gets typed on the line.
//
// Area method: waste grows the square footage, then the next whole sheet or roll covers it.
// Wall layout: sheets are counted along each wall (no shared offcut between walls), then waste grows that count and rounds up.
// A roll's lap is taken off its width, so a 36 in roll with a 2 in lap covers 34 in.

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ceilQty = (n) => (n > 1e-9 ? Math.ceil(n - 1e-9) : 0);

export function sheetFromArea({ areaSf = 0, widthFt = 4, lengthFt = 8, wastePercent = 0 } = {}) {
  const area = Math.max(0, num(areaSf));
  const sheetSf = Math.max(0, num(widthFt)) * Math.max(0, num(lengthFt));
  const waste = Math.max(0, num(wastePercent));
  const needSf = area * (1 + waste / 100);
  const sheets = sheetSf > 0 ? ceilQty(needSf / sheetSf) : 0;
  const orderSf = sheets * sheetSf;
  return { sheetSf: r2(sheetSf), needSf: r2(needSf), sheets, orderSf: r2(orderSf), leftoverSf: r2(Math.max(0, orderSf - area)) };
}

export function rollFromArea({ areaSf = 0, widthIn = 36, lengthFt = 100, lapIn = 0, wastePercent = 0 } = {}) {
  const area = Math.max(0, num(areaSf));
  const widthFt = Math.max(0, num(widthIn)) / 12;
  const lapFt = Math.max(0, num(lapIn)) / 12;
  const coverW = Math.max(0, widthFt - Math.min(lapFt, widthFt));
  const length = Math.max(0, num(lengthFt));
  const coverSf = coverW * length;
  const waste = Math.max(0, num(wastePercent));
  const needSf = area * (1 + waste / 100);
  const rolls = coverSf > 0 ? ceilQty(needSf / coverSf) : 0;
  const orderSf = rolls * coverSf;
  return { coverWidthFt: r2(coverW), coverSf: r2(coverSf), needSf: r2(needSf), rolls, orderSf: r2(orderSf) };
}

// walls: [{ lengthFt, heightFt }]. orientation vertical: the sheet width runs along the wall and the sheet length runs up it.
export function wallRollout({ walls = [], widthFt = 4, lengthFt = 8, orientation = 'vertical', wastePercent = 0 } = {}) {
  const w = Math.max(0, num(widthFt));
  const len = Math.max(0, num(lengthFt));
  const horizontal = orientation === 'horizontal';
  const across = horizontal ? len : w;
  const up = horizontal ? w : len;
  let sheets = 0;
  let area = 0;
  const rows = [];
  for (const wall of walls) {
    const L = Math.max(0, num(wall?.lengthFt));
    const H = Math.max(0, num(wall?.heightFt));
    area += L * H;
    const along = across > 0 ? ceilQty(L / across) : 0;
    const courses = up > 0 ? ceilQty(H / up) : 0;
    const n = along * courses;
    sheets += n;
    rows.push({ lengthFt: r2(L), heightFt: r2(H), along, courses, sheets: n, areaSf: r2(L * H) });
  }
  const waste = Math.max(0, num(wastePercent));
  const sheetsWithWaste = ceilQty(sheets * (1 + waste / 100));
  return {
    orientation: horizontal ? 'horizontal' : 'vertical',
    acrossFt: r2(across),
    upFt: r2(up),
    areaSf: r2(area),
    sheets,
    sheetsWithWaste: sheets > 0 ? sheetsWithWaste : 0,
    orderSf: r2((sheets > 0 ? sheetsWithWaste : 0) * w * len),
    walls: rows,
  };
}

// "12x8, 10 x 9" -> [{ lengthFt, heightFt }]. The first number is the wall length, the second is the height.
export function parseWalls(text) {
  const walls = [];
  const re = /(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)/gi;
  let m;
  const s = String(text || '');
  while ((m = re.exec(s))) walls.push({ lengthFt: Number(m[1]), heightFt: Number(m[2]) });
  return walls;
}

function readNum(root, name) {
  return num(root.querySelector(`[name="${name}"]`)?.value);
}

export function bindSheetRollout(root = (typeof document !== 'undefined' ? document : null)) {
  const box = root?.querySelector?.('#sheet-rollout');
  if (!box || box.dataset.bound) return;
  box.dataset.bound = '1';
  const out = box.querySelector('[data-sheet-out]');
  const areaInput = box.querySelector('[name="area_sf"]');
  let lastCounts = { sheets: 0, rolls: 0 };
  const show = () => {
    const squares = box.querySelector('[name="as_squares"]')?.checked;
    const area = readNum(box, 'area_sf') * (squares ? 100 : 1);
    const widthFt = readNum(box, 'width_ft');
    const lengthFt = readNum(box, 'length_ft');
    const waste = readNum(box, 'waste_pct');
    const sheet = sheetFromArea({ areaSf: area, widthFt, lengthFt, wastePercent: waste });
    const roll = rollFromArea({ areaSf: area, widthIn: readNum(box, 'roll_width_in'), lengthFt: readNum(box, 'roll_length_ft'), lapIn: readNum(box, 'lap_in'), wastePercent: waste });
    const walls = wallRollout({ walls: parseWalls(box.querySelector('[name="walls"]')?.value), widthFt, lengthFt, orientation: box.querySelector('[name="orientation"]')?.value, wastePercent: waste });
    lastCounts = { sheets: walls.walls.length ? walls.sheetsWithWaste : sheet.sheets, rolls: roll.rolls };
    const wallLines = walls.walls.length
      ? walls.walls.map((w) => `${w.lengthFt} x ${w.heightFt} ft: ${w.along} across x ${w.courses} high = ${w.sheets}`).join('; ')
      : 'no walls typed';
    out.textContent = [
      `Sheets from area: ${sheet.sheets} (${sheet.sheetSf} sq ft each, ${sheet.needSf} sq ft with waste, order ${sheet.orderSf} sq ft)`,
      `Rolls from area: ${roll.rolls} (cover ${roll.coverWidthFt} ft wide, ${roll.coverSf} sq ft a roll, order ${roll.orderSf} sq ft)`,
      `Sheets laid on the walls (${walls.orientation}): ${walls.sheets} pieces, ${walls.sheetsWithWaste} with waste. ${wallLines}`,
    ].join('\n');
  };
  box.addEventListener('input', show);
  box.querySelectorAll('[data-preset]').forEach((btn) => btn.addEventListener('click', () => {
    const [w, len] = btn.getAttribute('data-preset').split('x');
    box.querySelector('[name="width_ft"]').value = w;
    box.querySelector('[name="length_ft"]').value = len;
    show();
  }));
  box.querySelectorAll('[data-sheet-use]').forEach((btn) => btn.addEventListener('click', () => {
    const kind = btn.getAttribute('data-sheet-use');
    const count = kind === 'rolls' ? lastCounts.rolls : lastCounts.sheets;
    const target = root.querySelector('[name="i_quantity"]') || root.querySelector('[name="q_qty_expr"]');
    if (target && count > 0) {
      target.value = String(count);
      target.focus?.();
    }
  }));
  const picks = box.querySelector('[name="area_pick"]');
  picks?.addEventListener('change', () => {
    const opt = picks.selectedOptions[0];
    if (!opt || !opt.value) return;
    if (areaInput) areaInput.value = opt.value;
    const asSq = box.querySelector('[name="as_squares"]');
    if (asSq) asSq.checked = false;
    show();
  });
  show();
}

if (typeof document !== 'undefined') {
  const go = () => bindSheetRollout();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
  else go();
}
