// Live Edit — CSS sanitization (the security boundary of the feature).
//
// The owner writes CSS in the browser panel; it is stored and then served
// to EVERY visitor of the workspace's pages inside a <style> element.
// That makes this module the one place a stored value could turn into a
// script vector, so the rule is allowlist-or-refuse, loudly: anything not
// provably inert CSS is rejected with an invalid_css error at save time —
// never silently rewritten into something the owner did not write.
//
// The model is deliberately narrow for v1: an override is ONE selector plus
// a declaration block (property: value pairs). No at-rules, no url(), no
// comments, no CSS escapes, no custom properties. The panel's sliders and
// its custom-CSS box both produce exactly this shape.

const fail = (message) => Object.assign(new Error(message), { code: 'invalid_css' });

// Properties the panel (or a hand-written declaration block) may set.
// Layout, box, type and paint properties only — nothing that loads a
// resource or changes behavior.
const ALLOWED_PROPERTIES = new Set([
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-width', 'border-style', 'border-color',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-radius', 'border-top-left-radius', 'border-top-right-radius',
  'border-bottom-left-radius', 'border-bottom-right-radius',
  'color', 'background', 'background-color', 'box-shadow',
  'font-size', 'font-weight', 'font-style', 'font-family', 'line-height',
  'letter-spacing', 'text-align', 'text-decoration', 'text-transform',
  'white-space', 'word-break', 'overflow-wrap',
  'display', 'visibility', 'opacity', 'position',
  'top', 'right', 'bottom', 'left', 'z-index',
  'overflow', 'overflow-x', 'overflow-y',
  'gap', 'row-gap', 'column-gap', 'flex', 'flex-direction', 'flex-wrap',
  'flex-grow', 'flex-shrink', 'flex-basis', 'order',
  'justify-content', 'align-items', 'align-content', 'align-self',
  'object-fit', 'object-position', 'aspect-ratio', 'transform',
  'cursor', 'pointer-events', 'vertical-align', 'float', 'clear',
  'list-style', 'list-style-type',
]);

// Tokens that can never appear in a value or a selector: style-breakout,
// script schemes, resource loads, legacy script bindings, CSS escapes
// (which can re-spell any of the above), and comment openers.
const BANNED = [
  '<', '>', '\\', '/*', 'expression', 'javascript:', 'vbscript:',
  'url(', '@import', '@charset', 'behavior', '-moz-binding', 'data:text',
];
// Selectors get one exception: the child combinator '>' is legitimate CSS
// and inert inside <style> (only a '<' can open the </style breakout).
const BANNED_SELECTOR = BANNED.filter((t) => t !== '>');

function assertClean(text, what, tokens = BANNED) {
  const lower = text.toLowerCase();
  for (const token of tokens) {
    if (lower.includes(token)) throw fail(`Live Edit refused the ${what}: it contains "${token}", which is never allowed in a style override.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw fail(`Live Edit refused the ${what}: control characters are not allowed.`);
}

export function sanitizeDeclarations(input) {
  if (typeof input !== 'string' || !input.trim()) throw fail('Live Edit needs at least one CSS declaration (property: value).');
  if (input.length > 4000) throw fail('Live Edit declaration block is too long (4000 characters max).');
  assertClean(input, 'CSS');
  if (/[{}]/.test(input)) throw fail('Live Edit refused the CSS: braces are not allowed — an override is declarations only (the selector is chosen in the panel).');
  const out = [];
  for (const rawPart of input.split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const colon = part.indexOf(':');
    if (colon < 1) throw fail(`Live Edit refused the declaration "${part.slice(0, 60)}": it is not a property: value pair.`);
    const prop = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim().replace(/\s+/g, ' ');
    if (!/^-?[a-z][a-z0-9-]*$/.test(prop)) throw fail(`Live Edit refused the property "${prop.slice(0, 60)}".`);
    if (prop.startsWith('--')) throw fail('Live Edit refused the CSS: custom properties (--*) are not allowed in an override.');
    if (!ALLOWED_PROPERTIES.has(prop)) throw fail(`Live Edit refused the property "${prop}": it is not in the override allowlist.`);
    if (!value) throw fail(`Live Edit refused the declaration "${prop}": the value is empty.`);
    if (value.length > 300) throw fail(`Live Edit refused the value for "${prop}": 300 characters max.`);
    assertClean(value, `value for "${prop}"`);
    out.push(`${prop}:${value}`);
  }
  if (!out.length) throw fail('Live Edit needs at least one CSS declaration (property: value).');
  return out.join(';');
}

const SELECTOR_CHARS = /^[a-zA-Z0-9\s.#:>+~*[\]="'\-_,()]+$/;

export function sanitizeSelector(input) {
  if (typeof input !== 'string' || !input.trim()) throw fail('Live Edit needs a selector — pick an element on the page first.');
  const selector = input.trim().replace(/\s+/g, ' ');
  if (selector.length > 500) throw fail('Live Edit selector is too long (500 characters max).');
  assertClean(selector, 'selector', BANNED_SELECTOR);
  if (/[{};@]/.test(selector)) throw fail('Live Edit refused the selector: it contains characters a selector never needs.');
  if (!SELECTOR_CHARS.test(selector)) throw fail('Live Edit refused the selector: unsupported characters.');
  for (const part of selector.split(',')) {
    if (!part.trim()) throw fail('Live Edit refused the selector: an empty selector in the list.');
  }
  return selector;
}

export function composeRule(selector, declarations) {
  return `${sanitizeSelector(selector)}{${sanitizeDeclarations(declarations)}}`;
}
