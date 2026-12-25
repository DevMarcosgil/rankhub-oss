// src/field/cc-annotations-studio.js
// CompanyCam Parity — Wave 1: Non-Destructive Vector Annotations, Watermarks, Redaction & Transform Pipeline
// Node 22 ESM, zero external dependencies, strict CSP-safe SVG rendering.

import crypto from 'node:crypto';

export const ALLOWED_ANNOTATION_KINDS = Object.freeze([
  'arrow',
  'circle',
  'rect',
  'freehand',
  'callout',
  'label',
  'measurement_line',
  'blur_redact',
  'logo_sticker',
  'timestamp_stamp',
]);

export const DEFAULT_BRAND_PALETTE = Object.freeze({
  crr: '#D97706', // Acme Roofing amber
  cps: '#0F766E', // Acme Property Services teal
  cbr: '#B45309', // Central Kentucky Roofing warm bronze
  realty: '#B91C1C', // Keller Williams Commonwealth red
  facility: '#1D4ED8', // Facility Maintenance neutral blue
  default: '#EF4444', // High-contrast inspection red
});

// Sensitive patterns to redact automatically from any annotation caption/callout/label
const ACCESS_CODE_PATTERNS = [
  /\b(?:door|gate|lockbox|supra|combo|combination|alarm|keypad|pin|access|entry|security)\s*(?:code|pin|#|number|num)?\s*[:=\-#]?\s*[A-Z0-9*#\-]{3,12}\b/gi,
  /\bcode\s*(?:is|:|=)\s*[0-9*#]{3,10}\b/gi,
  /\b(?:ssn|social\s*security)\s*[:=#]?\s*\d{3}-?\d{2}-?\d{4}\b/gi,
];

const MAX_LAYERS = 200;
const MAX_POINTS_FREEHAND = 500;
const MAX_TEXT_LEN = 240;

export function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function redactSensitiveText(text) {
  if (typeof text !== 'string' || !text) {
    return { text: '', redacted: false, matches: 0 };
  }
  let out = text;
  let matches = 0;
  for (const re of ACCESS_CODE_PATTERNS) {
    out = out.replace(re, () => {
      matches += 1;
      return '[REDACTED]';
    });
  }
  return { text: out.slice(0, MAX_TEXT_LEN), redacted: matches > 0, matches };
}

function clamp01(n, fallback = 0) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(1, Number(v.toFixed(4))));
}

function sanitizeColor(color, brandKey = 'default') {
  if (typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color.trim())) {
    return color.trim().toUpperCase();
  }
  return DEFAULT_BRAND_PALETTE[brandKey] || DEFAULT_BRAND_PALETTE.default;
}

function makeLayerId() {
  return 'ann_' + crypto.randomBytes(6).toString('hex');
}

export function normalizeAnnotationLayer(input, opts = {}) {
  if (!input || typeof input !== 'object') {
    throw new Error('Annotation layer must be an object');
  }
  const kind = String(input.kind || '').trim().toLowerCase();
  if (!ALLOWED_ANNOTATION_KINDS.includes(kind)) {
    throw new Error(`Unsupported annotation kind: ${kind}`);
  }

  const brandKey = opts.brandKey || 'default';
  const strokeWidth = Math.max(1, Math.min(16, Number(input.strokeWidth ?? 3)));
  const opacity = Math.max(0.1, Math.min(1, Number(input.opacity ?? 1)));
  const color = sanitizeColor(input.color, brandKey);
  const nowIso = opts.nowIso || new Date().toISOString();

  const base = {
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : makeLayerId(),
    kind,
    color,
    strokeWidth,
    opacity,
    locked: Boolean(input.locked),
    visible: input.visible !== false,
    authorId: input.authorId ? String(input.authorId) : null,
    createdAt: input.createdAt || nowIso,
    updatedAt: nowIso,
    redacted: false,
  };

  if (kind === 'arrow' || kind === 'measurement_line') {
    base.x1 = clamp01(input.x1, 0.2);
    base.y1 = clamp01(input.y1, 0.2);
    base.x2 = clamp01(input.x2, 0.6);
    base.y2 = clamp01(input.y2, 0.6);
    if (kind === 'measurement_line') {
      const unit = ['ft', 'in', 'm', 'cm', 'sq'].includes(input.unit) ? input.unit : 'ft';
      const val = Number(input.measurementValue);
      base.unit = unit;
      base.measurementValue = Number.isFinite(val) && val >= 0 ? Number(val.toFixed(2)) : null;
      const r = redactSensitiveText(input.text || (base.measurementValue !== null ? `${base.measurementValue} ${unit}` : ''));
      base.text = r.text;
      base.redacted = r.redacted;
    }
    return base;
  }

  if (kind === 'circle') {
    base.cx = clamp01(input.cx, 0.5);
    base.cy = clamp01(input.cy, 0.5);
    base.rx = Math.max(0.01, Math.min(0.5, clamp01(input.rx ?? input.r, 0.1)));
    base.ry = Math.max(0.01, Math.min(0.5, clamp01(input.ry ?? input.r, base.rx)));
    return base;
  }

  if (kind === 'rect' || kind === 'blur_redact' || kind === 'logo_sticker' || kind === 'timestamp_stamp') {
    base.x = clamp01(input.x, 0.1);
    base.y = clamp01(input.y, 0.1);
    base.w = Math.max(0.02, Math.min(1 - base.x, clamp01(input.w, 0.25)));
    base.h = Math.max(0.02, Math.min(1 - base.y, clamp01(input.h, 0.15)));
    if (kind === 'blur_redact') {
      base.blurRadius = Math.max(6, Math.min(40, Number(input.blurRadius ?? 18)));
      base.reason = ['license_plate', 'face', 'access_code', 'address', 'other'].includes(input.reason)
        ? input.reason
        : 'other';
    }
    if (kind === 'logo_sticker') {
      base.brandKey = brandKey;
      base.logoAsset = typeof input.logoAsset === 'string' && input.logoAsset.startsWith('/static/')
        ? input.logoAsset
        : null;
      base.label = redactSensitiveText(input.label || '').text;
    }
    if (kind === 'timestamp_stamp') {
      const r = redactSensitiveText(input.text || nowIso.slice(0, 16).replace('T', ' '));
      base.text = r.text;
      base.redacted = r.redacted;
      base.showGps = Boolean(input.showGps);
      base.gpsLabel = base.showGps ? redactSensitiveText(input.gpsLabel || '').text : '';
    }
    return base;
  }

  if (kind === 'freehand') {
    const rawPts = Array.isArray(input.points) ? input.points : [];
    const points = rawPts.slice(0, MAX_POINTS_FREEHAND).map((pt) => ({
      x: clamp01(pt?.x, 0),
      y: clamp01(pt?.y, 0),
    }));
    if (points.length < 2) {
      throw new Error('Freehand annotation requires at least 2 points');
    }
    base.points = points;
    return base;
  }

  base.x = clamp01(input.x, 0.5);
  base.y = clamp01(input.y, 0.5);
  if (kind === 'callout') {
    base.anchorX = clamp01(input.anchorX, Math.max(0, base.x - 0.1));
    base.anchorY = clamp01(input.anchorY, Math.max(0, base.y - 0.1));
  }
  const r = redactSensitiveText(input.text || '');
  base.text = r.text;
  base.redacted = r.redacted;
  base.fontSize = Math.max(10, Math.min(48, Number(input.fontSize ?? 16)));
  return base;
}

export function normalizeTransformStack(input = {}) {
  const rotateDeg = [0, 90, 180, 270].includes(Number(input.rotateDeg)) ? Number(input.rotateDeg) : 0;
  const flipH = Boolean(input.flipH);
  const flipV = Boolean(input.flipV);
  const brightness = Math.max(-0.5, Math.min(0.5, Number(input.brightness ?? 0) || 0));
  const contrast = Math.max(-0.5, Math.min(0.5, Number(input.contrast ?? 0) || 0));

  let crop = null;
  if (input.crop && typeof input.crop === 'object') {
    const x = clamp01(input.crop.x, 0);
    const y = clamp01(input.crop.y, 0);
    const w = Math.max(0.05, Math.min(1 - x, clamp01(input.crop.w, 1)));
    const h = Math.max(0.05, Math.min(1 - y, clamp01(input.crop.h, 1)));
    crop = { x, y, w, h };
  }

  return {
    rotateDeg,
    flipH,
    flipV,
    brightness: Number(brightness.toFixed(2)),
    contrast: Number(contrast.toFixed(2)),
    crop,
  };
}

export function createAnnotationDocument(photoId, opts = {}) {
  if (!photoId) throw new Error('photoId is required');
  const nowIso = opts.nowIso || new Date().toISOString();
  return {
    photoId: String(photoId),
    brandKey: opts.brandKey || 'default',
    originalPreserved: true,
    version: 1,
    layers: [],
    transforms: normalizeTransformStack(opts.transforms || {}),
    history: [
      {
        version: 1,
        action: 'init',
        actorId: opts.actorId ? String(opts.actorId) : null,
        at: nowIso,
        layerCount: 0,
        snapshot: { layers: [], transforms: normalizeTransformStack(opts.transforms || {}) },
      },
    ],
    redoStack: [],
    updatedAt: nowIso,
  };
}

function pushVersion(doc, action, actorId, nowIso, nextLayers, nextTransforms) {
  const nextVersion = doc.version + 1;
  const entry = {
    version: nextVersion,
    action,
    actorId: actorId ? String(actorId) : null,
    at: nowIso,
    layerCount: nextLayers.length,
    snapshot: {
      layers: structuredClone(nextLayers),
      transforms: structuredClone(nextTransforms),
    },
  };
  return {
    ...doc,
    version: nextVersion,
    layers: nextLayers,
    transforms: nextTransforms,
    history: [...doc.history.slice(-24), entry],
    redoStack: [],
    updatedAt: nowIso,
  };
}

export function addAnnotationLayer(doc, layerInput, opts = {}) {
  if (doc.layers.length >= MAX_LAYERS) {
    throw new Error(`Maximum annotation layers (${MAX_LAYERS}) reached`);
  }
  const nowIso = opts.nowIso || new Date().toISOString();
  const layer = normalizeAnnotationLayer(layerInput, {
    brandKey: opts.brandKey || doc.brandKey,
    nowIso,
  });
  const nextLayers = [...doc.layers, layer];
  const nextDoc = pushVersion(doc, `add:${layer.kind}`, opts.actorId || layer.authorId, nowIso, nextLayers, doc.transforms);
  return { doc: nextDoc, layer };
}

export function updateAnnotationLayer(doc, layerId, patch, opts = {}) {
  const idx = doc.layers.findIndex((l) => l.id === layerId);
  if (idx === -1) throw new Error(`Annotation layer not found: ${layerId}`);
  const existing = doc.layers[idx];
  if (existing.locked && !opts.forceUnlock) {
    throw new Error(`Annotation layer is locked: ${layerId}`);
  }
  const nowIso = opts.nowIso || new Date().toISOString();
  const merged = normalizeAnnotationLayer(
    { ...existing, ...patch, id: existing.id, createdAt: existing.createdAt },
    { brandKey: opts.brandKey || doc.brandKey, nowIso }
  );
  const nextLayers = doc.layers.slice();
  nextLayers[idx] = merged;
  const nextDoc = pushVersion(doc, `update:${merged.kind}`, opts.actorId, nowIso, nextLayers, doc.transforms);
  return { doc: nextDoc, layer: merged };
}

export function removeAnnotationLayer(doc, layerId, opts = {}) {
  const existing = doc.layers.find((l) => l.id === layerId);
  if (!existing) throw new Error(`Annotation layer not found: ${layerId}`);
  if (existing.locked && !opts.forceUnlock) {
    throw new Error(`Annotation layer is locked: ${layerId}`);
  }
  const nowIso = opts.nowIso || new Date().toISOString();
  const nextLayers = doc.layers.filter((l) => l.id !== layerId);
  return pushVersion(doc, `remove:${existing.kind}`, opts.actorId, nowIso, nextLayers, doc.transforms);
}

export function applyPhotoTransforms(doc, transformPatch, opts = {}) {
  const nowIso = opts.nowIso || new Date().toISOString();
  const nextTransforms = normalizeTransformStack({ ...doc.transforms, ...transformPatch });
  return pushVersion(doc, 'transform', opts.actorId, nowIso, doc.layers, nextTransforms);
}

export function undoAnnotation(doc, opts = {}) {
  if (doc.history.length <= 1) {
    return { doc, undone: false };
  }
  const nowIso = opts.nowIso || new Date().toISOString();
  const popped = doc.history[doc.history.length - 1];
  const prevHistory = doc.history.slice(0, -1);
  const prevEntry = prevHistory[prevHistory.length - 1];
  return {
    undone: true,
    doc: {
      ...doc,
      version: prevEntry.version,
      layers: structuredClone(prevEntry.snapshot.layers),
      transforms: structuredClone(prevEntry.snapshot.transforms),
      history: prevHistory,
      redoStack: [...doc.redoStack.slice(-24), popped],
      updatedAt: nowIso,
    },
  };
}

export function redoAnnotation(doc, opts = {}) {
  if (!doc.redoStack || doc.redoStack.length === 0) {
    return { doc, redone: false };
  }
  const nowIso = opts.nowIso || new Date().toISOString();
  const restored = doc.redoStack[doc.redoStack.length - 1];
  return {
    redone: true,
    doc: {
      ...doc,
      version: restored.version,
      layers: structuredClone(restored.snapshot.layers),
      transforms: structuredClone(restored.snapshot.transforms),
      history: [...doc.history, restored],
      redoStack: doc.redoStack.slice(0, -1),
      updatedAt: nowIso,
    },
  };
}

export function renderAnnotationSvgOverlay(doc, { width = 1000, height = 750 } = {}) {
  const W = Math.max(100, Number(width) || 1000);
  const H = Math.max(100, Number(height) || 750);
  const parts = [];

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="cc-ann-svg" data-photo-id="${escapeXml(doc.photoId)}" data-version="${doc.version}">`
  );
  parts.push(
    `<defs>` +
      `<marker id="cc-arrowhead" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">` +
      `<polygon points="0 0, 10 3.5, 0 7" fill="context-stroke" />` +
      `</marker>` +
      `</defs>`
  );

  for (const l of doc.layers) {
    if (l.visible === false) continue;
    const sw = l.strokeWidth;
    const op = l.opacity;
    const c = escapeXml(l.color);

    if (l.kind === 'arrow') {
      parts.push(
        `<line data-layer-id="${escapeXml(l.id)}" x1="${(l.x1 * W).toFixed(1)}" y1="${(l.y1 * H).toFixed(1)}" x2="${(l.x2 * W).toFixed(1)}" y2="${(l.y2 * H).toFixed(1)}" stroke="${c}" stroke-width="${sw}" stroke-opacity="${op}" stroke-linecap="round" marker-end="url(#cc-arrowhead)" />`
      );
    } else if (l.kind === 'measurement_line') {
      const x1 = l.x1 * W;
      const y1 = l.y1 * H;
      const x2 = l.x2 * W;
      const y2 = l.y2 * H;
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - 8;
      parts.push(
        `<g data-layer-id="${escapeXml(l.id)}" opacity="${op}">` +
          `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${c}" stroke-width="${sw}" stroke-dasharray="6,4" />` +
          `<circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="4" fill="${c}" />` +
          `<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="4" fill="${c}" />` +
          (l.text
            ? `<text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" fill="${c}" font-family="system-ui,sans-serif" font-size="14" font-weight="700" text-anchor="middle">${escapeXml(l.text)}</text>`
            : '') +
          `</g>`
      );
    } else if (l.kind === 'circle') {
      parts.push(
        `<ellipse data-layer-id="${escapeXml(l.id)}" cx="${(l.cx * W).toFixed(1)}" cy="${(l.cy * H).toFixed(1)}" rx="${(l.rx * W).toFixed(1)}" ry="${(l.ry * H).toFixed(1)}" fill="none" stroke="${c}" stroke-width="${sw}" stroke-opacity="${op}" />`
      );
    } else if (l.kind === 'rect') {
      parts.push(
        `<rect data-layer-id="${escapeXml(l.id)}" x="${(l.x * W).toFixed(1)}" y="${(l.y * H).toFixed(1)}" width="${(l.w * W).toFixed(1)}" height="${(l.h * H).toFixed(1)}" fill="none" stroke="${c}" stroke-width="${sw}" stroke-opacity="${op}" rx="4" />`
      );
    } else if (l.kind === 'blur_redact') {
      parts.push(
        `<rect data-layer-id="${escapeXml(l.id)}" data-redact-reason="${escapeXml(l.reason)}" x="${(l.x * W).toFixed(1)}" y="${(l.y * H).toFixed(1)}" width="${(l.w * W).toFixed(1)}" height="${(l.h * H).toFixed(1)}" fill="#0F172A" fill-opacity="0.92" rx="4" />`
      );
    } else if (l.kind === 'freehand') {
      const d = l.points
        .map((p, i) => `${i === 0 ? 'M' : 'L'}${(p.x * W).toFixed(1)},${(p.y * H).toFixed(1)}`)
        .join(' ');
      parts.push(
        `<path data-layer-id="${escapeXml(l.id)}" d="${d}" fill="none" stroke="${c}" stroke-width="${sw}" stroke-opacity="${op}" stroke-linecap="round" stroke-linejoin="round" />`
      );
    } else if (l.kind === 'callout' || l.kind === 'label') {
      const tx = l.x * W;
      const ty = l.y * H;
      const leader =
        l.kind === 'callout'
          ? `<line x1="${(l.anchorX * W).toFixed(1)}" y1="${(l.anchorY * H).toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="${c}" stroke-width="2" />`
          : '';
      parts.push(
        `<g data-layer-id="${escapeXml(l.id)}" opacity="${op}">${leader}` +
          `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" fill="${c}" font-family="system-ui,sans-serif" font-size="${l.fontSize}" font-weight="600">${escapeXml(l.text)}</text>` +
          `</g>`
      );
    } else if (l.kind === 'timestamp_stamp' || l.kind === 'logo_sticker') {
      const bx = l.x * W;
      const by = l.y * H;
      const bw = l.w * W;
      const bh = l.h * H;
      const txt = l.kind === 'timestamp_stamp' ? [l.text, l.gpsLabel].filter(Boolean).join(' · ') : (l.label || l.brandKey);
      parts.push(
        `<g data-layer-id="${escapeXml(l.id)}" opacity="${op}">` +
          `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="#0F172A" fill-opacity="0.72" rx="6" />` +
          `<text x="${(bx + 10).toFixed(1)}" y="${(by + bh * 0.62).toFixed(1)}" fill="#FFFFFF" font-family="system-ui,sans-serif" font-size="13" font-weight="600">${escapeXml(txt)}</text>` +
          `</g>`
      );
    }
  }

  parts.push('</svg>');
  return parts.join('');
}

export function summarizeAnnotations(doc) {
  const visible = doc.layers.filter((l) => l.visible !== false);
  const byKind = {};
  let hasRedactions = false;
  let hasMeasurements = false;
  for (const l of visible) {
    byKind[l.kind] = (byKind[l.kind] || 0) + 1;
    if (l.kind === 'blur_redact' || l.redacted) hasRedactions = true;
    if (l.kind === 'measurement_line') hasMeasurements = true;
  }
  return {
    photoId: doc.photoId,
    version: doc.version,
    totalLayers: visible.length,
    byKind,
    hasRedactions,
    hasMeasurements,
    hasTransforms: Boolean(
      doc.transforms.rotateDeg ||
        doc.transforms.flipH ||
        doc.transforms.flipV ||
        doc.transforms.brightness ||
        doc.transforms.contrast ||
        doc.transforms.crop
    ),
    originalPreserved: true,
  };
}
