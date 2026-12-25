// W5.1 (GHL-701, GHL-700): the safe expression language for form calculations and conditions. ONE file, two users: the server
// imports it through src/crm/form-expr.js (the authoritative score and computed values) and the public form page loads it as an ES
// module (display only). It is a small recursive-descent parser over a fixed grammar. There is no eval, no Function, no property access
// and no call into the host: a formula can only read the numbers it is given.
//
//   numbers          12  3.5
//   question refs    {roof_age}  or a bare roof_age   (a name is [a-z][a-z0-9_]*; unknown or blank = 0)
//   operators        + - * / %   unary - and !   < <= > >= == !=   && ||   ( )
//   functions        min max round floor ceil abs if(cond, then, else)
//
// Caps: formula length, token count, nesting depth and node count. Division or remainder by zero is 0. Results are finite numbers
// rounded to 6 places; a comparison or logical operator yields 1 or 0.
export const MAX_LEN = 300;
export const MAX_TOKENS = 160;
export const MAX_DEPTH = 12;
export const MAX_NODES = 160;
const FUNCS = { min: [1, 6], max: [1, 6], round: [1, 2], floor: [1, 1], ceil: [1, 1], abs: [1, 1], if: [3, 3] };

export class ExprError extends Error {}
const bad = (m) => { throw new ExprError(m); };

function tokenize(src) {
  if (typeof src !== 'string') bad('A formula is text');
  if (src.length > MAX_LEN) bad(`A formula can be up to ${MAX_LEN} characters`);
  const out = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t') { i++; continue; }
    if (out.length >= MAX_TOKENS) bad('That formula is too long');
    if (c >= '0' && c <= '9' || (c === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      let j = i; while (j < src.length && (src[j] >= '0' && src[j] <= '9' || src[j] === '.')) j++;
      const text = src.slice(i, j);
      if (!/^\d{1,12}(\.\d{1,8})?$|^\.\d{1,8}$/.test(text)) bad(`"${text.slice(0, 20)}" is not a number`);
      out.push({ t: 'num', v: Number(text) }); i = j; continue;
    }
    if (c === '{') {
      const j = src.indexOf('}', i);
      const name = j < 0 ? '' : src.slice(i + 1, j).trim();
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) bad('A {reference} must name a question, like {roof_age}');
      out.push({ t: 'ref', v: name }); i = j + 1; continue;
    }
    if (c >= 'a' && c <= 'z') {
      let j = i; while (j < src.length && /[a-z0-9_]/.test(src[j])) j++;
      const name = src.slice(i, j);
      if (name.length > 40) bad('A question name is up to 40 characters');
      let k = j; while (src[k] === ' ') k++;
      if (src[k] === '(') { if (!Object.prototype.hasOwnProperty.call(FUNCS, name)) bad(`Unknown function ${name}`); out.push({ t: 'fn', v: name }); }
      else out.push({ t: 'ref', v: name });
      i = j; continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '==', '!=', '&&', '||'].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/%<>!(),'.includes(c)) { out.push({ t: c === '(' || c === ')' || c === ',' ? c : 'op', v: c }); i++; continue; }
    bad(`Unexpected "${c.length === 1 && c.charCodeAt(0) > 31 ? c : '?'}" in the formula`);
  }
  return out;
}

// -> AST. Throws ExprError on anything outside the grammar.
export function parse(src) {
  const toks = tokenize(src);
  if (!toks.length) bad('The formula is empty');
  let p = 0; let nodes = 0;
  const peek = () => toks[p];
  const isOp = (v) => peek() && peek().t === 'op' && peek().v === v;
  const node = (n) => { if (++nodes > MAX_NODES) bad('That formula is too long'); return n; };
  const enter = (d) => { if (d > MAX_DEPTH) bad('That formula is nested too deeply'); return d + 1; };
  function orExpr(d) { let l = andExpr(d); while (isOp('||')) { p++; l = node({ k: 'bin', op: '||', l, r: andExpr(d) }); } return l; }
  function andExpr(d) { let l = cmpExpr(d); while (isOp('&&')) { p++; l = node({ k: 'bin', op: '&&', l, r: cmpExpr(d) }); } return l; }
  function cmpExpr(d) {
    const l = addExpr(d);
    const t = peek();
    if (t && t.t === 'op' && ['<', '<=', '>', '>=', '==', '!='].includes(t.v)) { p++; return node({ k: 'bin', op: t.v, l, r: addExpr(d) }); }
    return l;
  }
  function addExpr(d) { let l = mulExpr(d); while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = node({ k: 'bin', op, l, r: mulExpr(d) }); } return l; }
  function mulExpr(d) { let l = unary(d); while (isOp('*') || isOp('/') || isOp('%')) { const op = toks[p++].v; l = node({ k: 'bin', op, l, r: unary(d) }); } return l; }
  function unary(d) {
    if (isOp('-') || isOp('!')) { const op = toks[p++].v; return node({ k: 'un', op, e: unary(enter(d)) }); }
    return primary(d);
  }
  function primary(d) {
    const t = toks[p++];
    if (!t) bad('The formula ends too soon');
    if (t.t === 'num') return node({ k: 'num', v: t.v });
    if (t.t === 'ref') return node({ k: 'ref', v: t.v });
    if (t.t === '(') { const e = orExpr(enter(d)); if (toks[p++]?.t !== ')') bad('A bracket is not closed'); return e; }
    if (t.t === 'fn') {
      if (toks[p++]?.t !== '(') bad('A function needs brackets');
      const args = [];
      if (toks[p]?.t !== ')') { args.push(orExpr(enter(d))); while (toks[p]?.t === ',') { p++; args.push(orExpr(enter(d))); } }
      if (toks[p++]?.t !== ')') bad('A bracket is not closed');
      const [lo, hi] = FUNCS[t.v];
      if (args.length < lo || args.length > hi) bad(`${t.v} takes ${lo === hi ? lo : `${lo} to ${hi}`} values`);
      return node({ k: 'fn', name: t.v, args });
    }
    return bad('The formula is not valid here');
  }
  const ast = orExpr(0);
  if (p < toks.length) bad('The formula has extra text at the end');
  return ast;
}

const num = (x) => (Number.isFinite(x) && Math.abs(x) <= 1e12 ? x : 0); // a result beyond a trillion is clamped to 0 so a stored answer stays small
// vars: { key: number }. A key that is missing, blank or not a number reads as 0.
export function evaluate(ast, vars = {}) {
  const get = (k) => { const v = Object.prototype.hasOwnProperty.call(vars, k) ? Number(vars[k]) : 0; return Number.isFinite(v) ? v : 0; };
  const ev = (n) => {
    switch (n.k) {
      case 'num': return n.v;
      case 'ref': return get(n.v);
      case 'un': { const v = ev(n.e); return n.op === '-' ? -v : (v ? 0 : 1); }
      case 'bin': {
        if (n.op === '&&') return ev(n.l) && ev(n.r) ? 1 : 0;
        if (n.op === '||') return ev(n.l) || ev(n.r) ? 1 : 0;
        const a = ev(n.l); const b = ev(n.r);
        switch (n.op) {
          case '+': return num(a + b); case '-': return num(a - b); case '*': return num(a * b);
          case '/': return b === 0 ? 0 : num(a / b); case '%': return b === 0 ? 0 : num(a % b);
          case '<': return a < b ? 1 : 0; case '<=': return a <= b ? 1 : 0; case '>': return a > b ? 1 : 0; case '>=': return a >= b ? 1 : 0;
          case '==': return a === b ? 1 : 0; default: return a !== b ? 1 : 0;
        }
      }
      default: {
        const a = n.args;
        switch (n.name) {
          case 'min': return Math.min(...a.map(ev)); case 'max': return Math.max(...a.map(ev));
          case 'abs': return Math.abs(ev(a[0])); case 'floor': return Math.floor(ev(a[0])); case 'ceil': return Math.ceil(ev(a[0]));
          case 'round': { const d = a[1] ? Math.max(0, Math.min(6, Math.trunc(ev(a[1])))) : 0; const m = 10 ** d; return Math.round(ev(a[0]) * m) / m; }
          default: return ev(a[0]) ? ev(a[1]) : ev(a[2]);
        }
      }
    }
  };
  return Math.round(num(ev(ast)) * 1e6) / 1e6;
}

export function refsOf(ast, out = new Set()) {
  if (ast.k === 'ref') out.add(ast.v);
  else if (ast.k === 'bin') { refsOf(ast.l, out); refsOf(ast.r, out); }
  else if (ast.k === 'un') refsOf(ast.e, out);
  else if (ast.k === 'fn') ast.args.forEach((x) => refsOf(x, out));
  return out;
}
// parse + evaluate in one step; returns null when the formula is invalid (the caller decides what that means).
export function run(src, vars) { try { return evaluate(parse(src), vars); } catch (e) { if (e instanceof ExprError) return null; throw e; } }
