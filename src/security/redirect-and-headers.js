/**
 * RankHub Pre-Launch Security Hardening — Redirects, Headers, CSS/HTML Sanitization,
 * and Multi-Tenant Origin Isolation.
 */

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const SAFE_FONT_RE = /^[a-z0-9\s,'"-]{1,80}$/i;

export function safeRelativeRedirect(raw, fallback = '/overview') {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  if (!s || s.length > 2048) return fallback;
  if (/[\x00-\x1f\x7f\\]/.test(s)) return fallback;
  if (!s.startsWith('/') || s.startsWith('//') || s.startsWith('/\\')) return fallback;
  try {
    const resolved = new URL(s, 'https://rankhub.internal');
    if (resolved.origin !== 'https://rankhub.internal') return fallback;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

export function safeExternalRedirect(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 4096 || /[\x00-\x1f\x7f]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function sanitizeHexColor(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  return HEX_COLOR_RE.test(s) ? s.toLowerCase() : null;
}

export function buildSafeBrandStyle(tokens = {}) {
  const lines = [];
  const colorMap = [
    ['primary', '--brand-primary'],
    ['accent', '--brand-accent'],
    ['bg', '--brand-bg'],
    ['surface', '--brand-surface'],
    ['ink', '--brand-ink'],
  ];
  for (const [key, cssVar] of colorMap) {
    const hex = sanitizeHexColor(tokens[key]);
    if (hex) lines.push(`${cssVar}:${hex};`);
  }
  if (typeof tokens.font === 'string' && SAFE_FONT_RE.test(tokens.font.trim())) {
    const safeFont = tokens.font.trim().replace(/[;{}<>]/g, '');
    if (safeFont) lines.push(`--brand-font:${safeFont};`);
  }
  return lines.length ? `:root{${lines.join('')}}` : '';
}

export function sanitizePublicHtmlFragment(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';

  let out = raw
    .replace(/<(script|style|iframe|object|embed|svg|math|form|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|svg|math|form|template|noscript|meta|link|base)\b[^>]*\/?>/gi, '');

  const ALLOWED_TAGS = new Set(['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'a', 'span']);

  out = out.replace(/<\/?([a-z0-9-]+)([^>]*)>/gi, (match, tagName, attrs) => {
    const tag = String(tagName).toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return '';
    if (match.startsWith('</')) return `</${tag}>`;
    if (tag === 'br') return '<br>';
    if (tag === 'a') {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs || '');
      const rawHref = hrefMatch ? (hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '') : '';
      const safeHref = safeExternalRedirect(rawHref);
      if (!safeHref) return '<span>';
      const escapedHref = safeHref.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return `<a href="${escapedHref}" rel="noopener noreferrer nofollow" target="_blank">`;
    }
    return `<${tag}>`;
  });

  return out.trim();
}

export function canRenderTenantHeadCode(reqHost, primaryAppHosts = ['ops.example.com', 'verticalagent.app', 'localhost', '127.0.0.1']) {
  if (typeof reqHost !== 'string' || !reqHost.trim()) return false;
  const host = reqHost.trim().toLowerCase().split(':')[0];
  for (const primary of primaryAppHosts) {
    const p = primary.toLowerCase();
    if (host === p || host === `www.${p}` || host === `app.${p}`) {
      return false;
    }
  }
  return true;
}

export function applyStrictDocumentHeaders(reply, opts = {}) {
  const {
    allowInlineStyle = true,
    allowSelfImages = false,
    allowFormSelf = false,
    noindex = true,
  } = opts;

  const directives = [
    "default-src 'none'",
    allowInlineStyle ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    allowSelfImages ? "img-src 'self' data:" : "img-src 'none'",
    "script-src 'none'",
    allowFormSelf ? "form-action 'self'" : "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];

  reply
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Frame-Options', 'DENY')
    .header('Referrer-Policy', 'no-referrer')
    .header('Cross-Origin-Resource-Policy', 'same-origin')
    .header('Cache-Control', 'private, no-store')
    .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
    .header('Content-Security-Policy', directives.join('; '));

  if (noindex) {
    reply.header('X-Robots-Tag', 'noindex, nofollow');
  }

  return reply;
}
