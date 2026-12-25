/**
 * CompanyCam Pro — Non-Destructive Vector Photo Annotation Engine
 * Supports: arrow, freehand, rect, ellipse, text, callout, ruler, blur, crop.
 */

import crypto from 'node:crypto';

export const ALLOWED_TOOLS = new Set([
  'arrow',
  'freehand',
  'rect',
  'ellipse',
  'text',
  'callout',
  'ruler',
  'blur',
  'crop',
]);

export const DEFAULT_COLORS = [
  '#EF4444',
  '#F59E0B',
  '#10B981',
  '#3B82F6',
  '#FFFFFF',
  '#111827',
];

export function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, Math.round(v * 10000) / 10000));
}

export function sanitizeHexColor(color, fallback = '#EF4444') {
  const s = String(color || '').trim();
  return /^#[0-9A-Fa-f]{6}$/.test(s) ? s.toUpperCase() : fallback;
}

export function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeLayer(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Annotation layer must be an object');
  }
  const type = String(raw.type || '').trim().toLowerCase();
  if (!ALLOWED_TOOLS.has(type)) {
    throw new Error(`Unsupported annotation tool: ${type}`);
  }
  const id = String(raw.id || `ann_${crypto.randomBytes(6).toString('hex')}`);
  const color = sanitizeHexColor(raw.color);
  const strokeWidth = Math.max(1, Math.min(24, Number(raw.strokeWidth ?? 4)));
  const opacity = Math.max(0.1, Math.min(1, Number(raw.opacity ?? 1)));

  const base = {
    id,
    type,
    color,
    strokeWidth,
    opacity,
    createdAt: raw.createdAt || new Date().toISOString(),
  };

  if (type === 'arrow' || type === 'ruler') {
    return {
      ...base,
      x1: clamp01(raw.x1),
      y1: clamp01(raw.y1),
      x2: clamp01(raw.x2),
      y2: clamp01(raw.y2),
      label: raw.label ? String(raw.label).slice(0, 80) : null,
    };
  }
  if (type === 'rect' || type === 'ellipse' || type === 'blur' || type === 'crop') {
    return {
      ...base,
      x: clamp01(raw.x),
      y: clamp01(raw.y),
      w: clamp01(raw.w),
      h: clamp01(raw.h),
      fillOpacity: type === 'blur' ? 0.92 : Math.max(0, Math.min(0.6, Number(raw.fillOpacity ?? 0))),
    };
  }
  if (type === 'freehand') {
    const pts = Array.isArray(raw.points) ? raw.points : [];
    if (pts.length < 2) throw new Error('Freehand layer requires at least 2 points');
    return {
      ...base,
      points: pts.slice(0, 500).map((p) => ({
        x: clamp01(Array.isArray(p) ? p[0] : p.x),
        y: clamp01(Array.isArray(p) ? p[1] : p.y),
      })),
    };
  }
  if (type === 'text' || type === 'callout') {
    const text = String(raw.text || '').trim().slice(0, 240);
    if (!text) throw new Error(`${type} layer requires non-empty text`);
    return {
      ...base,
      x: clamp01(raw.x),
      y: clamp01(raw.y),
      anchorX: type === 'callout' ? clamp01(raw.anchorX ?? raw.x) : undefined,
      anchorY: type === 'callout' ? clamp01(raw.anchorY ?? raw.y) : undefined,
      fontSize: Math.max(10, Math.min(48, Number(raw.fontSize ?? 18))),
      text,
    };
  }
  return base;
}

export function normalizeLayers(layers = []) {
  if (!Array.isArray(layers)) throw new Error('layers must be an array');
  return layers.slice(0, 200).map(normalizeLayer);
}

export function createAnnotationHistory(initialLayers = []) {
  const stack = [normalizeLayers(initialLayers)];
  let index = 0;

  return {
    current: () => stack[index].map((l) => ({ ...l })),
    push(nextLayers) {
      const normalized = normalizeLayers(nextLayers);
      stack.splice(index + 1);
      stack.push(normalized);
      index = stack.length - 1;
      return this.current();
    },
    undo() {
      if (index > 0) index -= 1;
      return this.current();
    },
    redo() {
      if (index < stack.length - 1) index += 1;
      return this.current();
    },
    canUndo: () => index > 0,
    canRedo: () => index < stack.length - 1,
    depth: () => stack.length,
  };
}

export function renderAnnotationsSvg(layers = [], width = 1200, height = 900) {
  const w = Math.max(100, Number(width) || 1200);
  const h = Math.max(100, Number(height) || 900);
  const safeLayers = normalizeLayers(layers);

  const defs = [];
  const elements = [];

  safeLayers.forEach((layer, idx) => {
    const sw = layer.strokeWidth;
    const op = layer.opacity;
    if (layer.type === 'arrow') {
      const markerId = `ccam-arrow-${idx}`;
      defs.push(
        `<marker id="${markerId}" markerWidth="10" markerHeight="10" refX="7" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="${layer.color}" /></marker>`
      );
      elements.push(
        `<line x1="${(layer.x1 * w).toFixed(1)}" y1="${(layer.y1 * h).toFixed(1)}" x2="${(layer.x2 * w).toFixed(1)}" y2="${(layer.y2 * h).toFixed(1)}" stroke="${layer.color}" stroke-width="${sw}" stroke-linecap="round" opacity="${op}" marker-end="url(#${markerId})" />`
      );
    } else if (layer.type === 'ruler') {
      const x1 = layer.x1 * w;
      const y1 = layer.y1 * h;
      const x2 = layer.x2 * w;
      const y2 = layer.y2 * h;
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      elements.push(
        `<g opacity="${op}"><line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${layer.color}" stroke-width="${sw}" stroke-dasharray="8 4" />` +
          `<circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="${sw + 2}" fill="${layer.color}" />` +
          `<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="${sw + 2}" fill="${layer.color}" />` +
          (layer.label
            ? `<rect x="${(mx - 44).toFixed(1)}" y="${(my - 14).toFixed(1)}" width="88" height="24" rx="6" fill="#111827" fill-opacity="0.85" />` +
              `<text x="${mx.toFixed(1)}" y="${(my + 3).toFixed(1)}" text-anchor="middle" fill="#FFFFFF" font-family="system-ui,sans-serif" font-size="13" font-weight="600">${escapeXml(layer.label)}</text>`
            : '') +
          `</g>`
      );
    } else if (layer.type === 'rect') {
      elements.push(
        `<rect x="${(layer.x * w).toFixed(1)}" y="${(layer.y * h).toFixed(1)}" width="${(layer.w * w).toFixed(1)}" height="${(layer.h * h).toFixed(1)}" stroke="${layer.color}" stroke-width="${sw}" fill="${layer.color}" fill-opacity="${layer.fillOpacity}" opacity="${op}" rx="4" />`
      );
    } else if (layer.type === 'ellipse') {
      const cx = (layer.x + layer.w / 2) * w;
      const cy = (layer.y + layer.h / 2) * h;
      const rx = (layer.w / 2) * w;
      const ry = (layer.h / 2) * h;
      elements.push(
        `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" stroke="${layer.color}" stroke-width="${sw}" fill="${layer.color}" fill-opacity="${layer.fillOpacity}" opacity="${op}" />`
      );
    } else if (layer.type === 'blur') {
      elements.push(
        `<rect x="${(layer.x * w).toFixed(1)}" y="${(layer.y * h).toFixed(1)}" width="${(layer.w * w).toFixed(1)}" height="${(layer.h * h).toFixed(1)}" fill="#1F2937" fill-opacity="0.92" rx="4" />`
      );
    } else if (layer.type === 'freehand') {
      const d = layer.points
        .map((p, i) => `${i === 0 ? 'M' : 'L'} ${(p.x * w).toFixed(1)} ${(p.y * h).toFixed(1)}`)
        .join(' ');
      elements.push(
        `<path d="${d}" fill="none" stroke="${layer.color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" opacity="${op}" />`
      );
    } else if (layer.type === 'text' || layer.type === 'callout') {
      const tx = layer.x * w;
      const ty = layer.y * h;
      const boxW = Math.min(w * 0.7, Math.max(80, layer.text.length * (layer.fontSize * 0.62) + 20));
      const boxH = layer.fontSize + 14;
      const leader =
        layer.type === 'callout'
          ? `<line x1="${(layer.anchorX * w).toFixed(1)}" y1="${(layer.anchorY * h).toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="${layer.color}" stroke-width="${Math.max(2, sw - 1)}" /><circle cx="${(layer.anchorX * w).toFixed(1)}" cy="${(layer.anchorY * h).toFixed(1)}" r="5" fill="${layer.color}" />`
          : '';
      elements.push(
        `<g opacity="${op}">${leader}<rect x="${tx.toFixed(1)}" y="${(ty - boxH + 6).toFixed(1)}" width="${boxW.toFixed(1)}" height="${boxH.toFixed(1)}" rx="6" fill="#111827" fill-opacity="0.86" stroke="${layer.color}" stroke-width="2" /><text x="${(tx + 10).toFixed(1)}" y="${ty.toFixed(1)}" fill="#FFFFFF" font-family="system-ui,sans-serif" font-size="${layer.fontSize}" font-weight="600">${escapeXml(layer.text)}</text></g>`
      );
    }
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>${defs.join('')}</defs>${elements.join('')}</svg>`;
}
