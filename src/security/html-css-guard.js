/**
 * RankHub Security Hardening — Wave 2: Multi-Tenant HTML/CSS Sanitizer, CSP & Open-Redirect Shield
 *
 * Addresses:
 *  - Unescaped pageHeadCode / pageBodyCode in views/layout-public.ejs & src/routes/booking.js
 *  - Unescaped brandStyle in views/layout-app.ejs & views/layout-public.ejs
 *  - Unescaped groupDesc in views/public/booking.ejs
 *  - Open Redirects on ?back=, ?next=, ?returnTo= query parameters
 *  - Missing strict security headers & CSP nonces
 */
import crypto from 'node:crypto';

const DANGEROUS_CSS_PATTERNS = [
  /<\/?style\b/gi,
  /<script\b/gi,
  /expression\s*\(/gi,
  /@import\b/gi,
  /@charset\b/gi,
  /behavior\s*:/gi,
  /-moz-binding\s*:/gi,
  /url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text\/html)/gi,
];

const DANGEROUS_HTML_TAGS = [
  'script', 'iframe', 'object', 'embed', 'applet', 'base', 'form',
  'input', 'button', 'textarea', 'select', 'style', 'link', 'meta',
  'svg', 'math', 'template', 'noscript', 'portal', 'frame', 'frameset',
];

const SAFE_HTML_TAGS = new Set([
  'p', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'ul', 'ol', 'li',
  'a', 'span', 'div', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'hr', 'small',
]);

/**
 * Generate a 128-bit cryptographic nonce for CSP script/style tags.
 */
export function generateCspNonce() {
  return crypto.randomBytes(16).toString('base64');
}

/**
 * Escape HTML special characters for safe interpolation.
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitize tenant-controlled CSS (e.g. brandStyle) to prevent </style> breakout,
 * @import exfiltration, and legacy script-in-CSS execution.
 */
export function sanitizeBrandCss(rawCss, { maxLength = 8192 } = {}) {
  if (typeof rawCss !== 'string' || !rawCss.trim()) return '';
  let css = rawCss.slice(0, maxLength);
  // Strip null bytes and HTML comment markers
  css = css.replace(/\0/g, '').replace(/<!--|-->/g, '');
  for (const rx of DANGEROUS_CSS_PATTERNS) {
    css = css.replace(rx, '/* blocked */');
  }
  // Never allow raw '<' or '>' inside a <style> tag
  css = css.replace(/[<>]/g, '');
  return css.trim();
}

/**
 * Sanitize tenant-controlled public HTML (e.g. booking groupDesc) using a strict
 * tag and attribute allowlist so no script execution is possible on shared origins.
 */
export function sanitizePublicHtml(rawHtml, { maxLength = 16384 } = {}) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) return '';
  let html = rawHtml.slice(0, maxLength).replace(/\0/g, '');

  // 1. Remove entire dangerous tag blocks (including inner text for script/style/svg)
  for (const tag of DANGEROUS_HTML_TAGS) {
    const blockRx = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    const singleRx = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
    html = html.replace(blockRx, '').replace(singleRx, '');
  }

  // 2. Strip HTML comments
  html = html.replace(/<!--[\s\S]*?-->/g, '');

  // 3. Filter remaining tags against SAFE_HTML_TAGS and strip unsafe attributes
  html = html.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g, (full, slash, rawTag, rawAttrs) => {
    const tag = rawTag.toLowerCase();
    if (!SAFE_HTML_TAGS.has(tag)) return '';
    if (slash) return `</${tag}>`;

    if (tag === 'a') {
      const hrefMatch = rawAttrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const rawHref = (hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '').trim();
      if (rawHref && /^(?:https?:\/\/|mailto:|tel:|\/(?!\/))/i.test(rawHref)) {
        return `<a href="${escapeHtml(rawHref)}" rel="noopener noreferrer nofollow">`;
      }
      return '<a>';
    }

    return `<${tag}>`;
  });

  return html.trim();
}

/**
 * Sanitize tenant pageHeadCode / pageBodyCode on shared-origin SaaS deployments.
 * Blocks arbitrary <script> injection while allowing verified analytics snippets
 * (GA4 measurement IDs or Meta Pixel IDs) or safe meta tags.
 */
export function sanitizeTenantHeadCode(rawCode, { allowArbitraryScripts = false } = {}) {
  if (typeof rawCode !== 'string' || !rawCode.trim()) return '';
  if (allowArbitraryScripts) {
    // Only permitted on isolated custom tenant domains that do NOT share RankHub auth cookies.
    return rawCode;
  }

  const out = [];
  // Allow only safe <meta name="description|robots|theme-color|google-site-verification" content="...">
  const metaRx = /<meta\s+[^>]*name\s*=\s*["'](description|robots|theme-color|google-site-verification|facebook-domain-verification)["'][^>]*content\s*=\s*["']([^"'<>]{1,300})["'][^>]*\/?>/gi;
  let m;
  while ((m = metaRx.exec(rawCode)) !== null) {
    out.push(`<meta name="${escapeHtml(m[1].toLowerCase())}" content="${escapeHtml(m[2])}">`);
  }
  return out.join('\n');
}

/**
 * Validate redirect targets (?back=, ?next=, ?returnTo=) to prevent Open Redirect attacks.
 * Only permits relative paths starting with a single '/' (blocks '//evil.com', '/\evil.com', 'javascript:').
 */
export function safeRedirectTarget(rawTarget, { fallback = '/', allowedHosts = [] } = {}) {
  if (typeof rawTarget !== 'string') return fallback;
  const trimmed = rawTarget.trim();
  if (!trimmed || /[\r\n\0\\]/.test(trimmed)) return fallback;

  // Relative path check: must start with single '/' and not '//'
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return fallback;
    return trimmed;
  }

  // Optional allowlisted absolute host check
  if (allowedHosts.length > 0) {
    try {
      const u = new URL(trimmed);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && allowedHosts.includes(u.hostname.toLowerCase())) {
        return u.toString();
      }
    } catch {
      return fallback;
    }
  }

  return fallback;
}

/**
 * Build production HTTP security headers for Fastify responses.
 */
export function buildSecurityHeaders({
  nonce = '',
  reportOnly = false,
  reportUri = '',
  allowInlineStyles = true,
  isHttps = true,
  frameAncestors = "'self'",
} = {}) {
  const scriptSrc = nonce
    ? `'self' 'nonce-${nonce}'`
    : "'self'";
  const styleSrc = allowInlineStyles
    ? "'self' 'unsafe-inline' https://fonts.googleapis.com"
    : `'self' 'nonce-${nonce}' https://fonts.googleapis.com`;

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
  ];
  if (isHttps) directives.push('upgrade-insecure-requests');
  if (reportUri) directives.push(`report-uri ${reportUri}`);

  const cspHeaderName = reportOnly
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';

  const headers = {
    [cspHeaderName]: directives.join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': frameAncestors === "'none'" ? 'DENY' : 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(self), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };

  if (isHttps) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }

  return headers;
}
