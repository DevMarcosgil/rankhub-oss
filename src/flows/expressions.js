// Safe, CSP-compliant n8n-style expression evaluator (zero eval / zero new Function)
// Supports:
//   {{ $json.customer.name }}
//   {{ $input.item.json.total_cents }}
//   {{ $node["Fetch Lead"].json.phone }}
//   {{ $vars.company_phone }}
//   {{ $now }}
//   Pipe transforms: {{ $json.name | trim | upper | default("Unknown") }}

const EXPR_TOKEN_RE = /\{\{\s*([^}]+?)\s*\}\}/g;
const FULL_EXPR_RE = /^\{\{\s*([^}]+?)\s*\}\}$/;

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function safeGetPath(root, segments) {
  let cur = root;
  for (const seg of segments) {
    if (cur == null) return undefined;
    if (BLOCKED_KEYS.has(seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function parsePathSegments(pathStr) {
  const segments = [];
  const re = /(?:\["([^"]+)"\]|\['([^']+)'\]|\[(\d+)\]|([^.[\]]+))/g;
  let match;
  while ((match = re.exec(pathStr)) !== null) {
    const key = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (key !== undefined && key !== '') {
      segments.push(key);
    }
  }
  return segments;
}

function parseFilterArgs(rawArgs) {
  if (!rawArgs) return [];
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(-?\d+(?:\.\d+)?)|true|false|null/g;
  let m;
  while ((m = re.exec(rawArgs)) !== null) {
    if (m[1] !== undefined) args.push(m[1]);
    else if (m[2] !== undefined) args.push(m[2]);
    else if (m[3] !== undefined) args.push(Number(m[3]));
    else if (m[0] === 'true') args.push(true);
    else if (m[0] === 'false') args.push(false);
    else if (m[0] === 'null') args.push(null);
  }
  return args;
}

function applyPipeFilter(value, rawFilter) {
  const m = rawFilter.trim().match(/^([a-zA-Z0-9_]+)(?:\((.*)\))?$/);
  if (!m) return value;
  const name = m[1].toLowerCase();
  const args = parseFilterArgs(m[2]);

  switch (name) {
    case 'trim':
      return typeof value === 'string' ? value.trim() : value;
    case 'lower':
    case 'lowercase':
      return typeof value === 'string' ? value.toLowerCase() : value;
    case 'upper':
    case 'uppercase':
      return typeof value === 'string' ? value.toUpperCase() : value;
    case 'default':
      return value === undefined || value === null || value === '' ? (args[0] ?? '') : value;
    case 'number':
      return value === null || value === undefined || value === '' ? null : Number(value);
    case 'string':
      return value == null ? '' : String(value);
    case 'boolean':
      return Boolean(value);
    case 'json':
      return JSON.stringify(value);
    case 'currency_cents': {
      if (!Number.isInteger(value)) return '—';
      const dollars = (value / 100).toFixed(2);
      return `$${dollars}`;
    }
    case 'date_iso': {
      if (!value) return '';
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
    }
    case 'length':
      return Array.isArray(value) || typeof value === 'string' ? value.length : 0;
    default:
      return value;
  }
}

function resolveBaseToken(token, ctx) {
  const trimmed = token.trim();

  // Literal primitives
  if (/^"([^"]*)"$/.test(trimmed)) return trimmed.slice(1, -1);
  if (/^'([^']*)'$/.test(trimmed)) return trimmed.slice(1, -1);
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;

  if (trimmed === '$now') {
    return ctx.nowIso || new Date().toISOString();
  }
  if (trimmed === '$itemIndex') {
    return ctx.itemIndex ?? 0;
  }
  if (trimmed === '$json') {
    return ctx.json ?? {};
  }
  if (trimmed.startsWith('$json.') || trimmed.startsWith('$json[')) {
    const rest = trimmed.slice('$json'.length);
    return safeGetPath(ctx.json ?? {}, parsePathSegments(rest));
  }
  if (trimmed.startsWith('$input.item.json')) {
    const rest = trimmed.slice('$input.item.json'.length);
    return rest ? safeGetPath(ctx.json ?? {}, parsePathSegments(rest)) : (ctx.json ?? {});
  }
  if (trimmed.startsWith('$vars.') || trimmed.startsWith('$vars[')) {
    const rest = trimmed.slice('$vars'.length);
    return safeGetPath(ctx.vars ?? {}, parsePathSegments(rest));
  }
  if (trimmed.startsWith('$node[')) {
    const m = trimmed.match(/^\$node\[(?:"([^"]+)"|'([^']+)')\]\.json(.*)$/);
    if (!m) return undefined;
    const nodeName = m[1] ?? m[2];
    const rest = m[3] || '';
    const nodeOutput = ctx.nodes?.[nodeName];
    if (!nodeOutput) return undefined;
    const firstJson = Array.isArray(nodeOutput) ? nodeOutput[0]?.json : nodeOutput.json;
    return rest ? safeGetPath(firstJson ?? {}, parsePathSegments(rest)) : firstJson;
  }

  return undefined;
}

export function evaluateSingleExpression(exprBody, ctx = {}) {
  const parts = exprBody.split('|').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  let value = resolveBaseToken(parts[0], ctx);
  for (let i = 1; i < parts.length; i += 1) {
    value = applyPipeFilter(value, parts[i]);
  }
  return value;
}

export function evaluateExpressionString(str, ctx = {}) {
  if (typeof str !== 'string') return str;
  if (!str.includes('{{')) return str;

  // If the entire string is a single expression, preserve native type (number/object/boolean/null)
  const fullMatch = str.match(FULL_EXPR_RE);
  if (fullMatch) {
    return evaluateSingleExpression(fullMatch[1], ctx);
  }

  return str.replace(EXPR_TOKEN_RE, (_whole, body) => {
    const val = evaluateSingleExpression(body, ctx);
    if (val === undefined || val === null) return '';
    if (typeof val === 'object') return JSON.stringify(val);
    return String(val);
  });
}

export function resolveParametersDeep(value, ctx = {}) {
  if (typeof value === 'string') {
    return evaluateExpressionString(value, ctx);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveParametersDeep(item, ctx));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (BLOCKED_KEYS.has(k)) continue;
      out[k] = resolveParametersDeep(v, ctx);
    }
    return out;
  }
  return value;
}
