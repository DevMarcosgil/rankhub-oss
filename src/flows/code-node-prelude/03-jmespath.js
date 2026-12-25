// Flows Code node sandbox prelude, part 3 of 4: the $jmespath subset.
// NOT imported by the host — its source text is installed INSIDE the
// sandbox's vm context by code-node-runner.js. Covers the shapes the
// imported corpus actually uses (verified against the bird's-eye workflow's
// 7 real calls): dot paths, quoted identifiers, [n]/[-n], [*] projections,
// [] flatten, multi-select lists and hashes, [?...] filters with
// ==/!=/</<=/>/>= against 'string', backtick-JSON, number, boolean and null
// literals, the | pipe, @, and the functions length/keys/values/sort/join/
// to_string/to_number/type/contains/abs/ceil/floor/max/min/sum/avg/reverse/
// starts_with/ends_with/not_null/merge. No sort_by/map (not in the samples).
function __jmLex(src) {
  var toks = [];
  var i = 0;
  var s = String(src);
  var BT = String.fromCharCode(96);
  while (i < s.length) {
    var c = s.charAt(i);
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === "'" || c === '"') {
      var q = c;
      var j = i + 1;
      var out = '';
      while (j < s.length && s.charAt(j) !== q) {
        if (s.charAt(j) === '\\' && j + 1 < s.length) { out += s.charAt(j + 1); j += 2; }
        else { out += s.charAt(j); j++; }
      }
      toks.push({ t: 'str', v: out });
      i = j + 1;
      continue;
    }
    if (c === BT) {
      var k = s.indexOf(BT, i + 1);
      if (k < 0) k = s.length;
      var raw = s.slice(i + 1, k);
      var val;
      try { val = JSON.parse(raw); } catch (e) { val = raw; }
      toks.push({ t: 'lit', v: val });
      i = k + 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(s.charAt(i + 1)))) {
      var m = /^-?\d+(\.\d+)?/.exec(s.slice(i));
      toks.push({ t: 'num', v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      var m2 = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      toks.push({ t: 'ident', v: m2[0] });
      i += m2[0].length;
      continue;
    }
    var two = s.substr(i, 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=') { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if ('.,[]{}()|?:<>@*'.indexOf(c) >= 0) { toks.push({ t: c, v: c }); i++; continue; }
    throw new Error('$jmespath: unexpected character ' + JSON.stringify(c));
  }
  toks.push({ t: 'eof', v: null });
  return toks;
}
function __jmParse(src) {
  var toks = __jmLex(src);
  var pos = 0;
  function peek() { return toks[pos]; }
  function next() { return toks[pos++]; }
  function expect(t) { var tk = next(); if (tk.t !== t) throw new Error('$jmespath: expected ' + t); return tk; }
  function parsePipe() {
    var left = parseChain();
    while (peek().t === '|') { next(); var right = parseChain(); left = { kind: 'pipe', left: left, right: right }; }
    return left;
  }
  function parseChain() {
    var node = parsePrimary();
    var steps = [];
    for (;;) {
      var tk = peek();
      if (tk.t === '.') {
        next();
        var nt = next();
        if (nt.t === 'ident') steps.push({ kind: 'field', name: nt.v });
        else if (nt.t === '*') steps.push({ kind: 'wildcardObj' });
        else if (nt.t === '{') { pos--; steps.push(parsePrimary()); }
        else if (nt.t === '[') { pos--; steps.push(parsePrimary()); }
        else throw new Error('$jmespath: expected identifier after .');
      } else if (tk.t === '[') {
        steps.push(parseBracket());
      } else break;
    }
    if (steps.length) return { kind: 'chain', base: node, steps: steps };
    return node;
  }
  function parseBracket() {
    expect('[');
    var tk = peek();
    if (tk.t === '*') { next(); expect(']'); return { kind: 'project' }; }
    if (tk.t === ']') { next(); return { kind: 'flatten' }; }
    if (tk.t === '?') { next(); var cond = parseOr(); expect(']'); return { kind: 'filter', cond: cond }; }
    if (tk.t === 'num') { next(); expect(']'); return { kind: 'index', index: tk.v }; }
    var items = [parsePipe()];
    while (peek().t === ',') { next(); items.push(parsePipe()); }
    expect(']');
    return { kind: 'multiList', items: items };
  }
  function parsePrimary() {
    var tk = next();
    if (tk.t === '@') return { kind: 'current' };
    if (tk.t === 'str') return { kind: 'literal', value: tk.v };
    if (tk.t === 'lit') return { kind: 'literal', value: tk.v };
    if (tk.t === 'num') return { kind: 'literal', value: tk.v };
    if (tk.t === '*') return { kind: 'wildcardObj' };
    if (tk.t === '[') { pos--; return parseBracket(); }
    if (tk.t === '{') {
      var pairs = [];
      if (peek().t !== '}') {
        for (;;) {
          var kt = next();
          if (kt.t !== 'ident' && kt.t !== 'str') throw new Error('$jmespath: expected key in multi-select hash');
          expect(':');
          pairs.push([kt.v, parsePipe()]);
          if (peek().t === ',') { next(); continue; }
          break;
        }
      }
      expect('}');
      return { kind: 'multiHash', pairs: pairs };
    }
    if (tk.t === 'ident') {
      if (peek().t === '(') {
        next();
        var args = [];
        if (peek().t !== ')') {
          args.push(parsePipe());
          while (peek().t === ',') { next(); args.push(parsePipe()); }
        }
        expect(')');
        return { kind: 'func', name: tk.v, args: args };
      }
      return { kind: 'field', name: tk.v };
    }
    throw new Error('$jmespath: unexpected token ' + tk.t);
  }
  function parseOr() {
    var left = parseAnd();
    while (peek().t === 'ident' && peek().v === 'or') { next(); left = { kind: 'or', left: left, right: parseAnd() }; }
    return left;
  }
  function parseAnd() {
    var left = parseCmp();
    while (peek().t === 'ident' && peek().v === 'and') { next(); left = { kind: 'and', left: left, right: parseCmp() }; }
    return left;
  }
  function parseCmp() {
    var left = parseChain();
    var tk = peek();
    if (tk.t === 'op' || tk.t === '<' || tk.t === '>') {
      next();
      var right = parseChain();
      return { kind: 'cmp', op: tk.v, left: left, right: right };
    }
    return left;
  }
  var ast = parsePipe();
  if (peek().t !== 'eof') throw new Error('$jmespath: trailing input');
  return ast;
}
function __jmTruthy(v) {
  if (v === null || v === undefined || v === false) return false;
  if (v === '') return false;
  if (Array.isArray(v) && v.length === 0) return false;
  if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) return false;
  return true;
}
function __jmField(v, name) {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return null;
  var out = v[name];
  return out === undefined ? null : out;
}
function __jmIndex(v, idx) {
  if (!Array.isArray(v)) return null;
  var i = idx < 0 ? v.length + idx : idx;
  var out = v[i];
  return out === undefined ? null : out;
}
function __jmFlattenInto(out, v) {
  if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) out.push(v[i]); }
  else if (v !== null && v !== undefined) out.push(v);
}
function __jmEval(node, value, projecting) {
  switch (node.kind) {
    case 'cmp': return { v: __jmCmp(node, value), p: false };
    case 'or': return { v: __jmTruthy(__jmEval(node.left, value, false).v) || __jmTruthy(__jmEval(node.right, value, false).v), p: false };
    case 'and': return { v: __jmTruthy(__jmEval(node.left, value, false).v) && __jmTruthy(__jmEval(node.right, value, false).v), p: false };
    case 'current': return { v: value, p: !!projecting };
    case 'literal': return { v: node.value, p: false };
    case 'pipe': {
      var l = __jmEval(node.left, value, projecting);
      return __jmEval(node.right, l.v, false);
    }
    case 'chain': {
      var cur = __jmEval(node.base, value, projecting);
      var v = cur.v;
      var p = cur.p;
      for (var i = 0; i < node.steps.length; i++) {
        var r = __jmStep(node.steps[i], v, p);
        v = r.v; p = r.p;
      }
      return { v: v, p: p };
    }
    case 'field': {
      if (projecting && Array.isArray(value)) {
        var out = [];
        for (var j = 0; j < value.length; j++) {
          var f = __jmField(value[j], node.name);
          if (f === null) continue;
          if (Array.isArray(f)) __jmFlattenInto(out, f); else out.push(f);
        }
        return { v: out, p: true };
      }
      return { v: __jmField(value, node.name), p: false };
    }
    default: return __jmStep(node, value, projecting);
  }
}
function __jmStep(step, value, projecting) {
  switch (step.kind) {
    case 'field': return __jmEval(step, value, projecting);
    case 'wildcardObj': {
      if (projecting && Array.isArray(value)) {
        var all = [];
        for (var i = 0; i < value.length; i++) __jmFlattenInto(all, __jmStep(step, value[i], false).v);
        return { v: all, p: true };
      }
      if (Array.isArray(value)) return { v: value.slice(), p: true };
      if (value && typeof value === 'object') {
        var vals = [];
        for (var k in value) if (Object.prototype.hasOwnProperty.call(value, k)) vals.push(value[k]);
        return { v: vals, p: true };
      }
      return { v: null, p: false };
    }
    case 'project': {
      if (!Array.isArray(value)) return { v: null, p: false };
      return { v: value, p: true };
    }
    case 'flatten': {
      var out = [];
      if (Array.isArray(value)) {
        for (var j = 0; j < value.length; j++) __jmFlattenInto(out, value[j]);
      } else if (value !== null && value !== undefined) out.push(value);
      return { v: out, p: true };
    }
    case 'index': {
      if (projecting && Array.isArray(value)) {
        var res = [];
        for (var q = 0; q < value.length; q++) {
          var iv = __jmIndex(value[q], step.index);
          if (iv !== null) res.push(iv);
        }
        return { v: res, p: true };
      }
      return { v: __jmIndex(value, step.index), p: false };
    }
    case 'filter': {
      if (!Array.isArray(value)) return { v: null, p: false };
      var kept = [];
      for (var f = 0; f < value.length; f++) {
        if (__jmTruthy(__jmEval(step.cond, value[f], false).v)) kept.push(value[f]);
      }
      return { v: kept, p: true };
    }
    case 'multiList': {
      var applyList = function (el) {
        return step.items.map(function (it) { return __jmEval(it, el, false).v; });
      };
      if (projecting && Array.isArray(value)) return { v: value.map(applyList), p: true };
      return { v: applyList(value), p: false };
    }
    case 'multiHash': {
      var applyHash = function (el) {
        var o = {};
        for (var h = 0; h < step.pairs.length; h++) o[step.pairs[h][0]] = __jmEval(step.pairs[h][1], el, false).v;
        return o;
      };
      if (projecting && Array.isArray(value)) return { v: value.map(applyHash), p: true };
      return { v: applyHash(value), p: false };
    }
    case 'func': return { v: __jmFunc(step, value), p: false };
    default: return __jmEval(step, value, projecting);
  }
}
function __jmFunc(node, value) {
  var args = node.args.map(function (a) { return __jmEval(a, value, false).v; });
  var a0 = args[0];
  switch (node.name) {
    case 'length': return (typeof a0 === 'string' || Array.isArray(a0)) ? a0.length : (a0 && typeof a0 === 'object' ? Object.keys(a0).length : null);
    case 'keys': return a0 && typeof a0 === 'object' ? Object.keys(a0) : null;
    case 'values': return a0 && typeof a0 === 'object' ? Object.keys(a0).map(function (k) { return a0[k]; }) : null;
    case 'sort': return Array.isArray(a0) ? a0.slice().sort(function (x, y) { return x < y ? -1 : x > y ? 1 : 0; }) : null;
    case 'reverse': return Array.isArray(a0) ? a0.slice().reverse() : (typeof a0 === 'string' ? a0.split('').reverse().join('') : null);
    case 'join': return Array.isArray(args[1]) ? args[1].join(String(a0)) : null;
    case 'to_string': return typeof a0 === 'string' ? a0 : JSON.stringify(a0 === undefined ? null : a0);
    case 'to_number': { var n = Number(a0); return Number.isNaN(n) ? null : n; }
    case 'type':
      if (a0 === null || a0 === undefined) return 'null';
      if (Array.isArray(a0)) return 'array';
      return typeof a0 === 'object' ? 'object' : typeof a0;
    case 'contains':
      if (typeof a0 === 'string') return a0.indexOf(String(args[1])) >= 0;
      if (Array.isArray(a0)) return a0.indexOf(args[1]) >= 0;
      return false;
    case 'starts_with': return typeof a0 === 'string' ? a0.indexOf(String(args[1])) === 0 : false;
    case 'ends_with': return typeof a0 === 'string' ? a0.slice(a0.length - String(args[1]).length) === String(args[1]) : false;
    case 'abs': return typeof a0 === 'number' ? Math.abs(a0) : null;
    case 'ceil': return typeof a0 === 'number' ? Math.ceil(a0) : null;
    case 'floor': return typeof a0 === 'number' ? Math.floor(a0) : null;
    case 'max': return Array.isArray(a0) && a0.length ? Math.max.apply(null, a0) : null;
    case 'min': return Array.isArray(a0) && a0.length ? Math.min.apply(null, a0) : null;
    case 'sum': return Array.isArray(a0) ? a0.reduce(function (s, x) { return s + (Number(x) || 0); }, 0) : null;
    case 'avg': return Array.isArray(a0) && a0.length ? a0.reduce(function (s, x) { return s + (Number(x) || 0); }, 0) / a0.length : null;
    case 'not_null': {
      for (var i = 0; i < args.length; i++) if (args[i] !== null && args[i] !== undefined) return args[i];
      return null;
    }
    case 'merge': {
      var o = {};
      for (var mI = 0; mI < args.length; mI++) {
        var srcObj = args[mI];
        if (srcObj && typeof srcObj === 'object') for (var mk in srcObj) if (Object.prototype.hasOwnProperty.call(srcObj, mk)) o[mk] = srcObj[mk];
      }
      return o;
    }
  }
  throw new Error('$jmespath: function ' + node.name + '() is not in the sandbox subset');
}
function __jmCmp(node, value) {
  var l = __jmEval(node.left, value, false).v;
  var r = __jmEval(node.right, value, false).v;
  switch (node.op) {
    case '==': return JSON.stringify(l) === JSON.stringify(r);
    case '!=': return JSON.stringify(l) !== JSON.stringify(r);
    case '<': return l < r;
    case '<=': return l <= r;
    case '>': return l > r;
    case '>=': return l >= r;
  }
  return false;
}
function $jmespath(data, expr) {
  var ast = __jmParse(expr);
  var evalNode = function (node, val) {
    if (node.kind === 'cmp') return __jmCmp(node, val);
    if (node.kind === 'or') return __jmTruthy(evalNode(node.left, val)) || __jmTruthy(evalNode(node.right, val));
    if (node.kind === 'and') return __jmTruthy(evalNode(node.left, val)) && __jmTruthy(evalNode(node.right, val));
    return __jmEval(node, val, false).v;
  };
  if (ast.kind === 'cmp' || ast.kind === 'or' || ast.kind === 'and') return evalNode(ast, data);
  return __jmEval(ast, data, false).v;
}
