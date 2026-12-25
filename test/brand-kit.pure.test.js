// Pure tests for the Brand Kit (Dec 20, 2026) — no DB. Run:
// node --test test/brand-kit.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeKit, kitLogo, contrastRatio, accentWarning, extractBrandFromHtml,
  resolveBrandTokens, TRADE_PRESETS,
} from '../src/brand-kit.js';

const PNG = 'data:image/png;base64,' + Buffer.from('x'.repeat(64)).toString('base64');

test('normalizeKit validates hex, fonts, voice caps', () => {
  const k = normalizeKit({ primary: '#0F2942', accent: '#D97706', font_heading: 'Archivo Condensed', voice: 'Direct and plain.' });
  assert.equal(k.primary, '#0f2942');
  assert.equal(k.accent, '#d97706');
  assert.throws(() => normalizeKit({ primary: 'navy' }), /hex colour/);
  assert.throws(() => normalizeKit({ font_heading: 'Bad;Font' }), /font/);
});

test('kitLogo reuses docLogo rules: PNG/JPEG data URL or https, SVG refused', () => {
  assert.equal(kitLogo(PNG), PNG);
  assert.equal(kitLogo('https://example.com/logo.png'), 'https://example.com/logo.png');
  assert.throws(() => kitLogo('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), /SVG/);
  assert.throws(() => kitLogo('http://example.com/logo.png'), /https/);
  assert.equal(kitLogo(''), '');
});

test('contrast: CRR navy on white passes AA normal, amber is flagged headlines-only', () => {
  assert.ok(contrastRatio('#0F2942', '#FFFFFF') > 14);
  const warn = accentWarning({ accent: '#D97706', background: '#FFFFFF' });
  assert.ok(warn && warn.ratio < 4.5 && /headlines\/buttons only/.test(warn.note));
  assert.equal(accentWarning({ accent: '#C2410C', background: '#FFFFFF' }), null);
});

test('extraction reproduces the design section 3 CRR shape from CSS variables', () => {
  const html = `<html><head><link rel="stylesheet" href="/site.css"><link rel="icon" href="/favicon-512.png">
    <meta property="og:image" content="https://acmeroofing.example/og.png"></head>
    <body><img src="/wp-content/uploads/crr-logo-reversed-on-charcoal.png" alt="logo"></body></html>`;
  const css = `:root{--ink:#1E2A32;--accent:#E5541B;--paper:#F2F5F6;--display:'Archivo Condensed';--body:'Public Sans';--utility:'Archivo';}`;
  const { fields, provenance } = extractBrandFromHtml({ html, css, baseUrl: 'https://acmeroofing.example/' });
  assert.equal(fields.primary, '#1e2a32');
  assert.equal(fields.accent, '#e5541b');
  assert.equal(fields.font_heading, 'Archivo Condensed');
  assert.equal(fields.font_body, 'Public Sans');
  assert.match(fields.logo_light_bg, /crr-logo-reversed-on-charcoal\.png$/);
  assert.equal(provenance.primary.source, 'website:https://acmeroofing.example/');
  assert.equal(provenance.primary.confidence, 'high');
});

test('resolver fallback identity: no kit -> project KV, then workspace KV, then brand_key palette, then neutral', () => {
  const none = resolveBrandTokens({ kit: null, projectKv: {}, workspaceKv: {}, brandKey: null });
  assert.equal(none.source, 'fallback');
  assert.equal(none.primary, '#0F172A'); // neutral
  const pal = resolveBrandTokens({ kit: null, projectKv: {}, workspaceKv: {}, brandKey: 'crr' });
  assert.equal(pal.primary, '#0F2942');
  assert.equal(pal.accent, '#D97706');
  const ws = resolveBrandTokens({ kit: null, projectKv: {}, workspaceKv: { logo: 'https://x/l.png', color: '#123456', secondary: '#654321' }, brandKey: 'crr' });
  assert.equal(ws.primary, '#123456');
  assert.equal(ws.logo, 'https://x/l.png');
  const proj = resolveBrandTokens({ kit: null, projectKv: { logo: 'https://x/p.png', color: '#abcdef' }, workspaceKv: { logo: 'https://x/l.png', color: '#123456' }, brandKey: 'crr' });
  assert.equal(proj.primary, '#abcdef');
  assert.equal(proj.logo, 'https://x/p.png');
});

test('resolver: an approved kit wins outright; a draft never resolves', () => {
  const kit = { status: 'approved', id: 7, version: 2, primary: '#111111', accent: '#222222', background: '#ffffff', surface: '#f8fafc', text: '#0f172a', font_heading: 'Archivo', font_body: 'Public Sans', font_utility: '', logo_light_bg: 'https://x/l.png', logo_dark_bg: '', logo_icon: '', voice: 'Plain.', photo_style: '', credential_line: '' };
  const r = resolveBrandTokens({ kit, projectKv: { color: '#abcdef' }, workspaceKv: {}, brandKey: 'crr' });
  assert.equal(r.source, 'kit');
  assert.equal(r.primary, '#111111');
  const d = resolveBrandTokens({ kit: { ...kit, status: 'draft' }, projectKv: {}, workspaceKv: {}, brandKey: null });
  assert.equal(d.source, 'fallback');
});

test('trade presets are valid kits', () => {
  for (const p of TRADE_PRESETS) {
    const k = normalizeKit(p);
    assert.equal(k.primary, p.primary.toLowerCase());
  }
});
