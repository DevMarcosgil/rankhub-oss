// W5.1 D-A4-076: custom CSS for a form, survey or quiz. The owner's text ends up inside a <style> on a public page of our own origin, so it is
// rebuilt from parsed rules, never echoed. Refused outright (the owner sees why): anything with "<", a backslash escape, an @-rule, url(),
// expression(), javascript:/data:/vbscript:, behavior/-moz-binding, and position:fixed. Every selector is scoped under .rh-form-custom, so a rule
// can only restyle the form card and nothing else on the page. Output is plain `selector{prop:value;...}` text safe to place in <style>.
export const MAX_CSS = 6000;
export const SCOPE = '.rh-form-custom';
const FORBIDDEN = [
  [/</, 'Custom CSS cannot contain "<"'],
  [/\\/, 'Custom CSS cannot contain backslash escapes'],
  [/@/, 'Custom CSS cannot use @-rules (no @import, no @font-face)'],
  [/url\s*\(/i, 'Custom CSS cannot use url(); use the image setting instead'],
  [/expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:|behavior\s*:|-moz-binding|image-set\s*\(|src\s*\(/i, 'That CSS uses something that is not allowed'],
  [/position\s*:\s*(fixed|sticky)/i, 'position: fixed and sticky are not allowed'],
];
const PROP = /^-?[a-z][a-z-]{0,48}$/;
const SEL_BAD = /[{};]/;

// -> { css } or { error }. `mobile` wraps the result in a max-width media query written by us, never by the owner.
export function sanitizeCss(input, { mobile = false } = {}) {
  let raw = String(input ?? '').replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  if (!raw) return { css: '' };
  if (raw.length > MAX_CSS) return { error: `Custom CSS can be up to ${MAX_CSS} characters` };
  for (const [rx, msg] of FORBIDDEN) if (rx.test(raw)) return { error: msg };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw)) return { error: 'Custom CSS has an unreadable character' };
  const out = [];
  let rest = raw;
  while (rest.trim()) {
    const open = rest.indexOf('{');
    if (open < 0) return { error: 'Each CSS rule needs { }' };
    const close = rest.indexOf('}', open);
    if (close < 0) return { error: 'A CSS rule is missing its closing }' };
    const selectors = rest.slice(0, open).trim();
    const body = rest.slice(open + 1, close);
    if (body.includes('{')) return { error: 'Nested CSS rules are not allowed' };
    if (!selectors || SEL_BAD.test(selectors)) return { error: 'A CSS rule has a bad selector' };
    const scoped = [];
    for (const sel of selectors.split(',')) {
      const s = sel.trim();
      if (!s || s.length > 120 || !/^[a-zA-Z0-9\s.#:>+~*_\-\[\]="'^$|()]+$/.test(s)) return { error: 'A CSS selector uses characters that are not allowed' };
      scoped.push(/^(html|body|:root)$/i.test(s) ? SCOPE : (s === SCOPE || s.startsWith(`${SCOPE} `)) ? s : `${SCOPE} ${s}`); // already scoped (a saved rule posted back) stays as it is
    }
    const decls = [];
    for (const d of body.split(';')) {
      if (!d.trim()) continue;
      const i = d.indexOf(':');
      if (i < 1) return { error: 'A CSS declaration needs "property: value"' };
      const prop = d.slice(0, i).trim().toLowerCase(); const val = d.slice(i + 1).trim();
      if (!PROP.test(prop)) return { error: `"${prop.slice(0, 30)}" is not a CSS property name` };
      if (!val || val.length > 200 || /[{}<>]/.test(val)) return { error: `The value for ${prop} is not allowed` };
      decls.push(`${prop}:${val}`);
    }
    if (decls.length) out.push(`${scoped.join(',')}{${decls.join(';')}}`);
    rest = rest.slice(close + 1);
  }
  const css = out.join('\n');
  return { css: mobile && css ? `@media (max-width:600px){${css}}` : css };
}
