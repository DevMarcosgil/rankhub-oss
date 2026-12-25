/**
 * Pack A — Bluebeam Takeoff & Markup Engine (pure geometry, scale calibration,
 * slope math, cutouts, centroids, count groups, undo history, CSV/XML export,
 * and Bluebeam takeoff PDF text-layer import parser).
 *
 * Builds around existing FIELD_PLAN_FILL magic fill without modifying it.
 * Zero invented prices or rates: all cost fields remain null unless supplied.
 */

const VALID_MARKUP_TYPES = Object.freeze([
  'length', 'area', 'count', 'line', 'arrow', 'polyline', 'polygon',
  'rectangle', 'ellipse', 'arc', 'cloud', 'image', 'snapshot'
]);

const VALID_STATUS_MODELS = Object.freeze({
  review: ['open', 'accepted', 'rejected', 'cancelled', 'completed'],
  migration: ['pending', 'verified', 'needs_recheck']
});

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function dist2D(a, b) {
  const dx = Number(b.x) - Number(a.x);
  const dy = Number(b.y) - Number(a.y);
  return Math.hypot(dx, dy);
}

/**
 * Calibrate scale by two pixel points + known real-world distance.
 */
function calibrateTwoPointScale({ pointA, pointB, knownDistance, unit = 'ft', pageStart = 1, pageEnd = 1, viewportName = null, viewportBounds = null }) {
  if (!pointA || !pointB) throw new Error('two_points_required');
  const distPx = dist2D(pointA, pointB);
  const distReal = Number(knownDistance);
  if (!(distPx > 0)) throw new Error('distinct_points_required');
  if (!(distReal > 0)) throw new Error('positive_known_distance_required');
  const pStart = Math.max(1, parseInt(pageStart, 10) || 1);
  const pEnd = Math.max(pStart, parseInt(pageEnd, 10) || pStart);
  return {
    calibrationMode: 'two_point',
    unit: String(unit || 'ft'),
    pixelsPerUnit: round4(distPx / distReal),
    pageStart: pStart,
    pageEnd: pEnd,
    viewportName: viewportName || null,
    viewportBounds: viewportBounds || null,
    pointA,
    pointB,
    knownDistance: distReal
  };
}

/**
 * Calibrate typed architectural or engineering scale (e.g. "1/4 in = 1 ft" at dpi=72).
 */
function calibrateTypedScale({ paperInches, realUnits, unit = 'ft', dpi = 72, pageStart = 1, pageEnd = 1, label = null, viewportName = null, viewportBounds = null }) {
  const pIn = Number(paperInches);
  const rUn = Number(realUnits);
  const res = Number(dpi) || 72;
  if (!(pIn > 0) || !(rUn > 0) || !(res > 0)) {
    throw new Error('invalid_typed_scale_parameters');
  }
  const pixelsPerUnit = round4((pIn * res) / rUn);
  const pStart = Math.max(1, parseInt(pageStart, 10) || 1);
  const pEnd = Math.max(pStart, parseInt(pageEnd, 10) || pStart);
  return {
    calibrationMode: 'typed',
    unit: String(unit || 'ft'),
    pixelsPerUnit,
    typedScaleLabel: label || `${pIn} in = ${rUn} ${unit}`,
    pageStart: pStart,
    pageEnd: pEnd,
    viewportName: viewportName || null,
    viewportBounds: viewportBounds || null
  };
}

/**
 * Resolve the active scale for a given page and optional point (supports multiple viewports per sheet).
 */
function resolveScaleForPoint(scales, pageNumber, point = null) {
  const page = parseInt(pageNumber, 10) || 1;
  const matching = (scales || []).filter((s) => page >= s.pageStart && page <= s.pageEnd);
  if (point && matching.length > 0) {
    const vp = matching.find((s) => {
      const b = s.viewportBounds;
      return b && point.x >= b.x && point.x <= (b.x + b.width) && point.y >= b.y && point.y <= (b.y + b.height);
    });
    if (vp) return vp;
  }
  return matching.find((s) => !s.viewportBounds) || matching[0] || null;
}

/**
 * Roof/surface slope multiplier from rise over run (e.g., 6/12 => sqrt(1 + 0.25) = 1.1180).
 */
function computeSlopeFactor(rise, run = 12) {
  const r = Number(rise);
  const rn = Number(run);
  if (!Number.isFinite(r) || r <= 0 || !Number.isFinite(rn) || rn <= 0) return 1;
  return Math.sqrt(1 + Math.pow(r / rn, 2));
}

function measurePolylineLength({ points, pixelsPerUnit, slopeRise = null, slopeRun = 12, unit = 'ft' }) {
  if (!Array.isArray(points) || points.length < 2) throw new Error('at_least_two_points_required');
  const ppu = Number(pixelsPerUnit);
  if (!(ppu > 0)) throw new Error('positive_scale_required');
  const segments = [];
  let totalPx = 0;
  for (let i = 1; i < points.length; i += 1) {
    const segPx = dist2D(points[i - 1], points[i]);
    totalPx += segPx;
    segments.push({
      index: i - 1,
      from: points[i - 1],
      to: points[i],
      length: round4(segPx / ppu),
      midpoint: {
        x: round4((points[i - 1].x + points[i].x) / 2),
        y: round4((points[i - 1].y + points[i].y) / 2)
      }
    });
  }
  const flatValue = round4(totalPx / ppu);
  const factor = slopeRise ? computeSlopeFactor(slopeRise, slopeRun) : 1;
  const slopedValue = round4(flatValue * factor);
  return { unit, measuredValue: flatValue, slopedValue, slopeFactor: round4(factor), segments };
}

function polygonAreaPx(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p1 = points[i];
    const p2 = points[(i + 1) % points.length];
    sum += (Number(p1.x) * Number(p2.y)) - (Number(p2.x) * Number(p1.y));
  }
  return Math.abs(sum) / 2;
}

function polygonCentroid(points) {
  if (!Array.isArray(points) || points.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (const p of points) {
    sx += Number(p.x);
    sy += Number(p.y);
  }
  return { x: round4(sx / points.length), y: round4(sy / points.length) };
}

/**
 * Area polygon with cutouts, segment labels, centroid, and optional slope.
 */
function measureAreaPolygon({ points, cutouts = [], pixelsPerUnit, slopeRise = null, slopeRun = 12, unit = 'sq ft' }) {
  if (!Array.isArray(points) || points.length < 3) throw new Error('at_least_three_points_required');
  const ppu = Number(pixelsPerUnit);
  if (!(ppu > 0)) throw new Error('positive_scale_required');
  const grossPx = polygonAreaPx(points);
  const cutoutPx = (cutouts || []).reduce((acc, poly) => acc + polygonAreaPx(poly), 0);
  const netPx = Math.max(0, grossPx - cutoutPx);
  const sqPpu = ppu * ppu;
  const netArea = round4(netPx / sqPpu);
  const factor = slopeRise ? computeSlopeFactor(slopeRise, slopeRun) : 1;
  const slopedArea = round4(netArea * factor);

  const segments = [];
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    segments.push({
      index: i,
      length: round4(dist2D(a, b) / ppu),
      midpoint: { x: round4((a.x + b.x) / 2), y: round4((a.y + b.y) / 2) }
    });
  }

  return {
    unit,
    grossValue: round4(grossPx / sqPpu),
    cutoutValue: round4(cutoutPx / sqPpu),
    measuredValue: netArea,
    slopedValue: slopedArea,
    slopeFactor: round4(factor),
    centroid: polygonCentroid(points),
    segments
  };
}

/**
 * Aggregate measurements panel totals grouped by subject.
 */
function summarizeMeasurementsBySubject(markups) {
  const bySubject = new Map();
  for (const m of (markups || [])) {
    if (m.isDeleted) continue;
    const key = String(m.subject || 'Uncategorized');
    if (!bySubject.has(key)) {
      bySubject.set(key, {
        subject: key,
        markupType: m.markupType,
        unit: m.unit || (m.markupType === 'count' ? 'ea' : null),
        itemCount: 0,
        totalMeasured: 0,
        totalSloped: 0,
        totalCount: 0
      });
    }
    const row = bySubject.get(key);
    row.itemCount += 1;
    if (m.measuredValue != null) row.totalMeasured = round4(row.totalMeasured + Number(m.measuredValue));
    if (m.slopedValue != null) row.totalSloped = round4(row.totalSloped + Number(m.slopedValue));
    if (m.countValue != null) row.totalCount += Number(m.countValue);
  }
  return Array.from(bySubject.values());
}

function escapeCsvCell(val) {
  const str = val == null ? '' : String(val);
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function exportTakeoffCsv(markups) {
  const headers = ['Subject', 'Label', 'Type', 'Page', 'Layer', 'Measured', 'Sloped', 'Count', 'Unit', 'Status', 'Thumbnail'];
  const lines = [headers.join(',')];
  for (const m of (markups || [])) {
    if (m.isDeleted) continue;
    lines.push([
      m.subject,
      m.label || '',
      m.markupType,
      m.pageNumber || 1,
      m.layerName || '',
      m.measuredValue ?? '',
      m.slopedValue ?? '',
      m.countValue ?? '',
      m.unit || '',
      m.statusValue || 'open',
      m.thumbnailRef || ''
    ].map(escapeCsvCell).join(','));
  }
  return lines.join('\n');
}

function escapeXml(val) {
  return String(val == null ? '' : val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function exportTakeoffXml(documentTitle, markups) {
  const rows = (markups || []).filter((m) => !m.isDeleted).map((m) => (
    `  <Markup type="${escapeXml(m.markupType)}" page="${escapeXml(m.pageNumber || 1)}" status="${escapeXml(m.statusValue || 'open')}">` +
    `<Subject>${escapeXml(m.subject)}</Subject>` +
    `<Label>${escapeXml(m.label || '')}</Label>` +
    `<Measured>${escapeXml(m.measuredValue ?? '')}</Measured>` +
    `<Sloped>${escapeXml(m.slopedValue ?? '')}</Sloped>` +
    `<Count>${escapeXml(m.countValue ?? '')}</Count>` +
    `<Unit>${escapeXml(m.unit || '')}</Unit>` +
    `</Markup>`
  )).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<TakeoffSummary document="${escapeXml(documentTitle || 'Untitled')}">\n${rows}\n</TakeoffSummary>`;
}

/**
 * Parse Bluebeam-style takeoff annotations extracted from PDF metadata/XFDF/JSON lines.
 */
function parseBluebeamImportPayload(rawPayload) {
  if (Array.isArray(rawPayload)) {
    return rawPayload.map((item, idx) => ({
      markupType: VALID_MARKUP_TYPES.includes(item.markupType) ? item.markupType : 'polygon',
      subject: String(item.subject || `Imported Markup ${idx + 1}`),
      label: item.label ? String(item.label) : null,
      pageNumber: Math.max(1, parseInt(item.pageNumber, 10) || 1),
      measuredValue: item.measuredValue != null ? Number(item.measuredValue) : null,
      unit: item.unit ? String(item.unit) : null,
      countValue: item.countValue != null ? parseInt(item.countValue, 10) : null,
      geometry: item.geometry || { points: [] }
    }));
  }
  const text = String(rawPayload || '');
  const imported = [];
  const regex = /<Markup\b([^>]*)>([\s\S]*?)<\/Markup>/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const getTag = (tag) => {
      const r = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body);
      return r ? r[1].trim() : '';
    };
    const typeMatch = /type="([^"]+)"/i.exec(attrs);
    const pageMatch = /page="([^"]+)"/i.exec(attrs);
    const rawType = typeMatch ? typeMatch[1].toLowerCase() : 'polygon';
    const measuredStr = getTag('Measured');
    const countStr = getTag('Count');
    imported.push({
      markupType: VALID_MARKUP_TYPES.includes(rawType) ? rawType : 'polygon',
      subject: getTag('Subject') || 'Imported Markup',
      label: getTag('Label') || null,
      pageNumber: Math.max(1, parseInt(pageMatch ? pageMatch[1] : '1', 10) || 1),
      measuredValue: measuredStr !== '' ? Number(measuredStr) : null,
      unit: getTag('Unit') || null,
      countValue: countStr !== '' ? parseInt(countStr, 10) : null,
      geometry: { importedFrom: 'xml' }
    });
  }
  return imported;
}

/**
 * Undo/redo stack helper for takeoff markups.
 */
function createUndoStack(initialEntries = []) {
  const undoStack = [...initialEntries];
  const redoStack = [];
  return {
    record(entry) {
      undoStack.push(entry);
      redoStack.length = 0;
    },
    undo() {
      if (undoStack.length === 0) return null;
      const entry = undoStack.pop();
      redoStack.push(entry);
      return entry;
    },
    redo() {
      if (redoStack.length === 0) return null;
      const entry = redoStack.pop();
      undoStack.push(entry);
      return entry;
    },
    counts() {
      return { undo: undoStack.length, redo: redoStack.length };
    }
  };
}

/**
 * Build a print-batch manifest honoring page ranges and markups on/off toggle.
 */
function buildPrintBatchPlan({ totalPages, pageRange = 'all', includeMarkups = true, visibleLayers = null }) {
  const maxPage = Math.max(1, parseInt(totalPages, 10) || 1);
  const pages = [];
  if (!pageRange || pageRange === 'all') {
    for (let p = 1; p <= maxPage; p += 1) pages.push(p);
  } else {
    const tokens = String(pageRange).split(',').map((s) => s.trim()).filter(Boolean);
    const seen = new Set();
    for (const tok of tokens) {
      if (tok.includes('-')) {
        const [a, b] = tok.split('-').map((n) => parseInt(n, 10));
        if (a > 0 && b >= a) {
          for (let p = a; p <= Math.min(b, maxPage); p += 1) {
            if (!seen.has(p)) { seen.add(p); pages.push(p); }
          }
        }
      } else {
        const p = parseInt(tok, 10);
        if (p >= 1 && p <= maxPage && !seen.has(p)) {
          seen.add(p);
          pages.push(p);
        }
      }
    }
  }
  return {
    pages,
    includeMarkups: Boolean(includeMarkups),
    visibleLayers: Array.isArray(visibleLayers) ? visibleLayers : null
  };
}

export {
  VALID_MARKUP_TYPES,
  VALID_STATUS_MODELS,
  calibrateTwoPointScale,
  calibrateTypedScale,
  resolveScaleForPoint,
  computeSlopeFactor,
  measurePolylineLength,
  measureAreaPolygon,
  summarizeMeasurementsBySubject,
  exportTakeoffCsv,
  exportTakeoffXml,
  parseBluebeamImportPayload,
  createUndoStack,
  buildPrintBatchPlan
};
