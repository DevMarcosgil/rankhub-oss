/**
 * RankHub ROS — Automated 7-Point 55-Year-Old Contractor Rubric Auditor
 * Node 22 ESM (Node 18+ compatible) | Zero external dependencies
 *
 * Audits any EJS template or rendered HTML string for:
 * 1. Strict CSP (zero inline onclick/onchange/onsubmit/javascript:)
 * 2. Zero developer metadata / env vars / server paths
 * 3. Optional caller-supplied forbidden brand/string patterns
 * 4. Zero raw accounting/SEO jargon (A/R Aging, GP AFTER LABOR, SERP Checker, PLA Research)
 * 5. Zero null-honesty leaks ($NaN, >undefined<, >null<)
 * 6. Max 1 primary CTA inside .ros-screen-header
 */

const INLINE_JS_RX = /\b(on(?:click|change|submit|input|focus|blur|keydown|keyup)\s*=|javascript:)/i;
const DEV_LEAK_RX = /\b(META_PAGE_TOKEN|PSI_API_KEY|XAI_API_KEY|SSO_OIDC_ENABLED|\/var\/www\/|\/srv\/rankhub)\b/;
const RAW_JARGON_RX = /\b(A\/R Aging|GP AFTER LABOR|SERP Checker|PLA Research|Source: own records)\b/;
const NULL_LEAK_RX = /(\$NaN|>undefined<|>null<)/;

export function auditMarkupFor55yoContractor(
  markup = '',
  { filename = 'screen', forbiddenPatterns = [] } = {}
) {
  const src = String(markup || '');
  const violations = [];

  if (INLINE_JS_RX.test(src)) violations.push(`${filename}: inline JS handler violates strict CSP`);
  if (DEV_LEAK_RX.test(src)) violations.push(`${filename}: developer env var or server path leaked`);
  if (RAW_JARGON_RX.test(src)) violations.push(`${filename}: raw accounting/SEO jargon not translated`);
  if (NULL_LEAK_RX.test(src)) violations.push(`${filename}: raw NaN/undefined/null text leaked`);

  for (const pat of Array.isArray(forbiddenPatterns) ? forbiddenPatterns : []) {
    const rx = pat instanceof RegExp ? pat : new RegExp(String(pat), 'i');
    if (rx.test(src)) {
      violations.push(`${filename}: forbidden pattern matched (${rx.source})`);
    }
  }

  // Check single primary CTA inside .ros-screen-header
  const headerMatches = src.match(/<header[^>]*class="[^"]*ros-screen-header[^"]*"[^>]*>[\s\S]*?<\/header>/gi) || [];
  for (const h of headerMatches) {
    const primaryCount = (h.match(/ros-btn-primary/g) || []).length;
    if (primaryCount > 1) {
      violations.push(`${filename}: .ros-screen-header has ${primaryCount} primary CTAs (max 1)`);
    }
  }

  return {
    filename,
    passed: violations.length === 0,
    violations,
  };
}

export function auditCssForRosGuardrails(css = '', { filename = 'styles.css' } = {}) {
  const src = String(css || '');
  const violations = [];

  // Must NEVER set global min-height: 48px on bare button/input/details>summary (protects field.photos-page.test.js)
  if (/(^|[},\s])(button|input|details\s*>\s*summary)\s*\{[^}]*min-height\s*:\s*48px/i.test(src)) {
    violations.push(`${filename}: forbidden global 48px min-height on bare button/input/details>summary`);
  }
  if (!/\.ros-btn\s*\{[^}]*min-height\s*:\s*48px/i.test(src)) {
    violations.push(`${filename}: .ros-btn must enforce min-height: 48px`);
  }
  if (!/\.ros-input\s*\{[^}]*font-size\s*:\s*16px/i.test(src)) {
    violations.push(`${filename}: .ros-input must enforce font-size: 16px (prevents iOS zoom)`);
  }

  return {
    filename,
    passed: violations.length === 0,
    violations,
  };
}
