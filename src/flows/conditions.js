// Shared condition evaluation for Flows logic nodes (IF / Filter / Switch).
//
// Legacy single-condition semantics (the pre-parity evalCondition) are kept
// byte-identical for untyped conditions — including the house deviations from
// n8n: string `contains` is case-insensitive here, and `eq` falls back to a
// String() compare. Parity Wave 2.1 adds typed evaluation: when a condition
// carries an n8n `type` (string/number/boolean/dateTime/array), values are
// coerced per class before comparing, and the extended operator set
// (not_contains, starts_with, ends_with, is_empty, is_not_empty, is_true,
// is_false, after, before, after_or_eq, before_or_eq) is available.

function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function isTrueValue(value) {
  return value === true || value === 'true' || value === 1;
}

function isFalseValue(value) {
  return value === false || value === 'false' || value === 0;
}

function legacyEq(left, right) {
  return left === right || String(left ?? '') === String(right ?? '');
}

function legacyContains(left, right) {
  return String(left ?? '').toLowerCase().includes(String(right ?? '').toLowerCase());
}

// The original evalCondition semantics from node-registry.js, unchanged
// (including 'not_exists' and 'regex', which predate the parity waves).
function evalLegacy(left, operator, right) {
  switch (operator) {
    case 'eq': return legacyEq(left, right);
    case 'neq': return left !== right && String(left ?? '') !== String(right ?? '');
    case 'gt': return Number(left) > Number(right);
    case 'gte': return Number(left) >= Number(right);
    case 'lt': return Number(left) < Number(right);
    case 'lte': return Number(left) <= Number(right);
    case 'contains': return legacyContains(left, right);
    case 'exists': return left !== undefined && left !== null && String(left).trim() !== '';
    case 'not_exists': return left === undefined || left === null || String(left).trim() === '';
    case 'regex': {
      try {
        return new RegExp(String(right ?? ''), 'i').test(String(left ?? ''));
      } catch {
        return false;
      }
    }
    default: return false;
  }
}

function evalExtended(left, operator, right) {
  switch (operator) {
    case 'not_contains': return !legacyContains(left, right);
    case 'starts_with': return typeof left === 'string' && typeof right === 'string' ? left.startsWith(right) : false;
    case 'ends_with': return typeof left === 'string' && typeof right === 'string' ? left.endsWith(right) : false;
    case 'is_empty': return isEmptyValue(left);
    case 'is_not_empty': return !isEmptyValue(left);
    case 'is_true': return isTrueValue(left);
    case 'is_false': return isFalseValue(left);
    case 'after': {
      const l = Date.parse(left); const r = Date.parse(right);
      return Number.isFinite(l) && Number.isFinite(r) ? l > r : false;
    }
    case 'before': {
      const l = Date.parse(left); const r = Date.parse(right);
      return Number.isFinite(l) && Number.isFinite(r) ? l < r : false;
    }
    case 'after_or_eq': {
      const l = Date.parse(left); const r = Date.parse(right);
      return Number.isFinite(l) && Number.isFinite(r) ? l >= r : false;
    }
    case 'before_or_eq': {
      const l = Date.parse(left); const r = Date.parse(right);
      return Number.isFinite(l) && Number.isFinite(r) ? l <= r : false;
    }
    default: return null; // not an extended operator
  }
}

// Typed coercion for the core comparison operators. Returns null when the
// type/operator pair has no typed rule, so the caller falls back to legacy.
function evalTyped(left, operator, right, type) {
  if (type === 'number') {
    if (!['eq', 'neq', 'gt', 'gte', 'lt', 'lte'].includes(operator)) return null;
    const l = left === '' || left == null ? NaN : Number(left);
    const r = right === '' || right == null ? NaN : Number(right);
    if (Number.isNaN(l) || Number.isNaN(r)) return operator === 'neq';
    switch (operator) {
      case 'eq': return l === r;
      case 'neq': return l !== r;
      case 'gt': return l > r;
      case 'gte': return l >= r;
      case 'lt': return l < r;
      case 'lte': return l <= r;
      default: return null;
    }
  }
  if (type === 'boolean') {
    if (!['eq', 'neq'].includes(operator)) return null;
    const coerce = (v) => (isTrueValue(v) ? true : isFalseValue(v) ? false : Boolean(v));
    return operator === 'eq' ? coerce(left) === coerce(right) : coerce(left) !== coerce(right);
  }
  if (type === 'dateTime' || type === 'date') {
    if (!['eq', 'neq', 'gt', 'gte', 'lt', 'lte'].includes(operator)) return null;
    const l = Date.parse(left); const r = Date.parse(right);
    if (!Number.isFinite(l) || !Number.isFinite(r)) return operator === 'neq';
    switch (operator) {
      case 'eq': return l === r;
      case 'neq': return l !== r;
      case 'gt': return l > r;
      case 'gte': return l >= r;
      case 'lt': return l < r;
      case 'lte': return l <= r;
      default: return null;
    }
  }
  if (type === 'string') {
    if (operator === 'eq') return String(left ?? '') === String(right ?? '');
    if (operator === 'neq') return String(left ?? '') !== String(right ?? '');
    return null; // contains etc. keep legacy string semantics
  }
  if (type === 'array') {
    if (operator === 'contains') return Array.isArray(left) ? left.some((entry) => legacyEq(entry, right)) : false;
    if (operator === 'eq') return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
    if (operator === 'neq') return JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);
    return null;
  }
  return null;
}

export function evalCondition(left, operator, right, type) {
  const op = String(operator || 'eq');
  const extended = evalExtended(left, op, right);
  if (extended !== null) return extended;
  if (type) {
    const typed = evalTyped(left, op, right, String(type));
    if (typed !== null) return typed;
  }
  return evalLegacy(left, op, right);
}

// Evaluate a full n8n-style condition group: every condition must hold for
// 'and', at least one for 'or'. An empty group never matches.
export function evaluateConditionGroup(conditions, combinator, evalOne) {
  const list = Array.isArray(conditions) ? conditions : [];
  if (list.length === 0) return false;
  if (String(combinator || 'and').toLowerCase() === 'or') return list.some((c) => evalOne(c));
  return list.every((c) => evalOne(c));
}
