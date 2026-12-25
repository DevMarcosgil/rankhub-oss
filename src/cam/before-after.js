/**
 * CompanyCam Pro — Before/After Studio & Branded Composite Engine
 */

import { escapeXml } from './annotations.js';

export const ALLOWED_LAYOUTS = new Set([
  'side_by_side',
  'top_bottom',
  'split_slider',
  'diagonal',
  'grid_2x2',
]);

export const BRAND_PALETTES = {
  crr: {
    key: 'crr',
    name: 'Acme Roofing',
    primary: '#0F2540',
    accent: '#D97706',
    text: '#FFFFFF',
    badge: 'Insured · (555) 010-0100',
  },
  cps: {
    key: 'cps',
    name: 'Acme Property Services',
    primary: '#111111',
    accent: '#C2410C',
    text: '#FFFFFF',
    badge: 'Insured · (555) 010-0100',
  },
  realty: {
    key: 'realty',
    name: 'Acme Property Group · Keller Williams Commonwealth',
    primary: '#991B1B',
    accent: '#1F2937',
    text: '#FFFFFF',
    badge: 'Keller Williams Commonwealth',
  },
  default: {
    key: 'default',
    name: 'Field Photo Comparison',
    primary: '#1E293B',
    accent: '#2563EB',
    text: '#FFFFFF',
    badge: 'Documented with FieldCam',
  },
};

export function resolveBrandPalette(brandKey = 'default', customBrand = null) {
  const key = String(brandKey || 'default').toLowerCase();
  const base = BRAND_PALETTES[key] || BRAND_PALETTES.default;
  if (!customBrand || typeof customBrand !== 'object') return { ...base };
  return {
    ...base,
    name: customBrand.name ? String(customBrand.name).slice(0, 120) : base.name,
    badge: customBrand.badge ? String(customBrand.badge).slice(0, 120) : base.badge,
    primary: /^#[0-9A-Fa-f]{6}$/.test(customBrand.primary || '') ? customBrand.primary : base.primary,
    accent: /^#[0-9A-Fa-f]{6}$/.test(customBrand.accent || '') ? customBrand.accent : base.accent,
  };
}

export function normalizeBeforeAfterConfig(input = {}) {
  const layout_mode = ALLOWED_LAYOUTS.has(input.layout_mode) ? input.layout_mode : 'split_slider';
  const split_pct = Math.max(10, Math.min(90, Number(input.split_pct ?? 50)));
  return {
    title: String(input.title || 'Before & After').trim().slice(0, 180),
    before_photo_id: Number(input.before_photo_id),
    after_photo_id: Number(input.after_photo_id),
    layout_mode,
    split_pct,
    before_label: String(input.before_label || 'BEFORE').trim().slice(0, 40),
    after_label: String(input.after_label || 'AFTER').trim().slice(0, 40),
    brand_key: String(input.brand_key || 'default').toLowerCase(),
    include_watermark: input.include_watermark === false || input.include_watermark === 0 ? 0 : 1,
    caption: input.caption ? String(input.caption).trim().slice(0, 500) : null,
  };
}

export function renderBeforeAfterSvg(pair, options = {}) {
  const cfg = normalizeBeforeAfterConfig(pair);
  const palette = resolveBrandPalette(cfg.brand_key, options.customBrand);
  const beforeSrc = String(options.beforeUrl || '');
  const afterSrc = String(options.afterUrl || '');
  const width = 1200;
  const headerH = cfg.include_watermark ? 76 : 0;
  const bodyH = 680;
  const totalH = headerH + bodyH;

  const headerSvg = cfg.include_watermark
    ? `<rect x="0" y="0" width="${width}" height="${headerH}" fill="${palette.primary}" />` +
      `<rect x="0" y="${headerH - 4}" width="${width}" height="4" fill="${palette.accent}" />` +
      `<text x="28" y="36" fill="${palette.text}" font-family="system-ui,sans-serif" font-size="22" font-weight="700">${escapeXml(cfg.title)}</text>` +
      `<text x="28" y="60" fill="${palette.text}" fill-opacity="0.82" font-family="system-ui,sans-serif" font-size="14">${escapeXml(palette.name)} · ${escapeXml(palette.badge)}</text>`
    : '';

  let bodySvg = '';
  if (cfg.layout_mode === 'top_bottom') {
    const halfH = bodyH / 2;
    bodySvg =
      `<image href="${escapeXml(beforeSrc)}" x="0" y="${headerH}" width="${width}" height="${halfH}" preserveAspectRatio="xMidYMid slice" />` +
      `<image href="${escapeXml(afterSrc)}" x="0" y="${headerH + halfH}" width="${width}" height="${halfH}" preserveAspectRatio="xMidYMid slice" />` +
      `<line x1="0" y1="${headerH + halfH}" x2="${width}" y2="${headerH + halfH}" stroke="#FFFFFF" stroke-width="4" />` +
      badgeSvg(20, headerH + 20, cfg.before_label, palette.primary) +
      badgeSvg(20, headerH + halfH + 20, cfg.after_label, palette.accent);
  } else {
    const splitX = cfg.layout_mode === 'side_by_side' ? width / 2 : (width * cfg.split_pct) / 100;
    bodySvg =
      `<defs><clipPath id="ba-left"><rect x="0" y="${headerH}" width="${splitX}" height="${bodyH}" /></clipPath>` +
      `<clipPath id="ba-right"><rect x="${splitX}" y="${headerH}" width="${width - splitX}" height="${bodyH}" /></clipPath></defs>` +
      `<image href="${escapeXml(beforeSrc)}" x="0" y="${headerH}" width="${cfg.layout_mode === 'side_by_side' ? splitX : width}" height="${bodyH}" preserveAspectRatio="xMidYMid slice" clip-path="url(#ba-left)" />` +
      `<image href="${escapeXml(afterSrc)}" x="${cfg.layout_mode === 'side_by_side' ? splitX : 0}" y="${headerH}" width="${cfg.layout_mode === 'side_by_side' ? width - splitX : width}" height="${bodyH}" preserveAspectRatio="xMidYMid slice" clip-path="url(#ba-right)" />` +
      `<line x1="${splitX}" y1="${headerH}" x2="${splitX}" y2="${totalH}" stroke="#FFFFFF" stroke-width="4" />` +
      badgeSvg(20, headerH + 20, cfg.before_label, palette.primary) +
      badgeSvg(width - 140, headerH + 20, cfg.after_label, palette.accent);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${totalH}" width="${width}" height="${totalH}">${headerSvg}${bodySvg}</svg>`;
}

function badgeSvg(x, y, label, bg) {
  return (
    `<g><rect x="${x}" y="${y}" width="120" height="32" rx="6" fill="${bg}" fill-opacity="0.92" />` +
    `<text x="${x + 60}" y="${y + 21}" text-anchor="middle" fill="#FFFFFF" font-family="system-ui,sans-serif" font-size="14" font-weight="700" letter-spacing="1">${escapeXml(label)}</text></g>`
  );
}
