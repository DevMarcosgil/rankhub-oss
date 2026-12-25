// r15-bank MCP tools (bank and credit-card statements into Books). DB-free: names, mapping to real registry keys and
// the page's real buttons, confirm refusals, statement text limits, schemas, the pure spending summary, and the stdio
// server over an in-memory transport with a fake REST caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, R15_TOOLS, BANK_MAX_TEXT_BYTES, toRestCall, shapeResult } from '../src/api/mcp-tools.js';
import { allTools } from '../src/ia.js';
import { MAX_TEXT_BYTES, MAPPING_FIELDS } from '../src/books/bank-parse.js';
import { summarize } from '../src/books/bank-analysis.js';
import { buildStdioServer } from '../bin/rankhub-mcp.js';

const KEYS = new Set(allTools().map((t) => `${t.toolkit}/${t.slug}`));
const NAMES = Object.keys(R15_TOOLS);
const NEEDS_CONFIRM = NAMES.filter((n) => 'confirm' in R15_TOOLS[n][1]);
const READS = NAMES.filter((n) => !NEEDS_CONFIRM.includes(n));
const keyOf = (path) => path.replace(/^\/api\/v1\/tools\//, '');
const STMT = 'Date,Description,Amount\n2026-09-01,SHELL OIL,-45.10\n';
const argsFor = (name) => {
  const [, props, required] = R15_TOOLS[name];
  const a = { confirm: true };
  for (const r of required) if (!(r in a)) a[r] = r === 'text' ? STMT : r === 'action' ? (name === 'bank_sheet_feed' ? 'sync' : 'add') : props[r].enum ? props[r].enum[0] : props[r].type === 'integer' ? 1 : props[r].type === 'array' ? [1] : 'x';
  return a;
};
// The buttons each page really handles (src/tools/books-bank.js perform tables and READ_STEPS).
const src = fs.readFileSync(new URL('../src/tools/books-bank.js', import.meta.url), 'utf8');
const pageActions = (key) => {
  const at = src.indexOf(`registerTool('${key}'`);
  assert.ok(at >= 0, `${key} is registered in books-bank.js`);
  const next = src.indexOf('registerTool(', at + 10);
  const chunk = src.slice(at, next < 0 ? undefined : next);
  const acts = [...chunk.matchAll(/^\s+'?([a-z-]+)'?: \{ perm:/gm)].map((m) => m[1]);
  const steps = { 'books/bank-import': ['preview'], 'books/bank-rules': ['test-rule'] }[key] || [];
  return new Set([...acts, ...steps]);
};

test('r15 tool names are unique across MCP_TOOLS and every one is listed', () => {
  const all = MCP_TOOLS.map((t) => t.name);
  assert.equal(new Set(all).size, all.length, 'duplicate MCP tool name');
  for (const n of NAMES) assert.equal(all.filter((x) => x === n).length, 1, n);
  assert.ok(NAMES.every((n) => n.startsWith('bank_')));
  assert.ok(NAMES.length >= 18);
});

test('every r15 tool maps to POST /api/v1/tools/<key> on a real Books bank page, and every button is one the page handles', () => {
  for (const n of NAMES) {
    const r = toRestCall(n, argsFor(n));
    assert.ok(r && !r.local, `${n} maps to a REST call: ${JSON.stringify(r?.local)}`);
    assert.equal(r.method, 'POST', n);
    assert.ok(KEYS.has(keyOf(r.path)), `${n}: ${keyOf(r.path)} is not in ia.js allTools()`);
    assert.match(keyOf(r.path), /^books\/bank(-[a-z]+)?$/, n);
    assert.equal('max_rows' in r.body, false, `${n} keeps max_rows out of the body`);
    if (r.body.action) assert.ok(pageActions(keyOf(r.path)).has(r.body.action), `${n}: ${r.body.action} is not a button of ${keyOf(r.path)}`);
  }
  for (const action of ['match', 'add', 'exclude', 'undo', 'note']) assert.equal(toRestCall('bank_line_action', { line_id: 3, action, confirm: true }).body.action, action);
  const pageNote = toRestCall('bank_line_action', { line_id: 3, action: 'note', note: 'ask', confirm: true });
  assert.ok(pageActions('books/bank-review').has(pageNote.body.action));
  assert.deepEqual(pageNote.body.params, { line_id: 3, note: 'ask' });
  for (const action of ['enable', 'disable', 'sync']) assert.equal(toRestCall('bank_sheet_feed', { bank_account_id: 1, action, confirm: true }).body.action, `sheet-${action}`);
  assert.deepEqual(toRestCall('bank_sheet_feed', { bank_account_id: 1, action: 'enable', title: 'Bank Feed – Chase ...9223', confirm: true }).body.params, { bank_account_id: 1, title: 'Bank Feed – Chase ...9223' });
  assert.equal(JSON.parse(toRestCall('bank_sheet_feed', { bank_account_id: 1, action: 'wipe', confirm: true }).local.content[0].text).error, 'bad_action');
});

test('reads never press a button; the two read steps press theirs without confirm', () => {
  const steps = { bank_import_preview: 'preview', bank_rule_test: 'test-rule' };
  for (const n of READS) {
    const b = toRestCall(n, argsFor(n)).body;
    assert.equal(b.confirm, undefined, `${n} sends no confirm`);
    assert.equal(R15_TOOLS[n][3].readOnlyHint, true, `${n} is annotated read-only`);
    if (steps[n]) { assert.equal(b.run, true, n); assert.equal(b.action, steps[n], n); } else { assert.equal(b.run, undefined, n); assert.equal(b.action, undefined, n); }
  }
  assert.deepEqual(toRestCall('bank_spending', { from: '2026-01-01', to: '2026-09-30', bank_account_id: 2, top: 5, include_excluded: true, project: 3, max_rows: 9 }).body,
    { project: 3, params: { from: '2026-01-01', to: '2026-09-30', bank_account_id: 2, top: 5, include_excluded: true } });
  assert.deepEqual(toRestCall('bank_review_queue', { bank_account_id: 4, status: 'all', offset: 50 }).body, { params: { bank_account_id: 4, status: 'all', offset: 50 } });
});

test('writes refuse without confirm=true, before any REST call', () => {
  for (const n of NEEDS_CONFIRM) {
    for (const confirm of [undefined, false, 'true', 1]) {
      const r = toRestCall(n, { ...argsFor(n), confirm });
      assert.ok(r.local, `${n} confirm=${confirm} answers locally`);
      assert.equal(r.path, undefined, 'no REST call');
      assert.equal(JSON.parse(r.local.content[0].text).error, 'confirm_required', n);
    }
    const ok = toRestCall(n, argsFor(n));
    assert.equal(ok.body.run, true, n);
    assert.equal(ok.body.confirm, true, n);
    assert.equal(R15_TOOLS[n][3].readOnlyHint, false, n);
  }
  for (const n of ['bank_import_commit', 'bank_line_action', 'bank_reconcile_finish', 'bank_reconcile_undo']) assert.equal(R15_TOOLS[n][3].destructiveHint, true, `${n} moves money`);
  const bad = toRestCall('bank_line_action', { line_id: 1, action: 'post', confirm: true });
  assert.equal(JSON.parse(bad.local.content[0].text).error, 'bad_action');
});

test('statement text: sent as the page fields, size-capped at bank-parse MAX_TEXT_BYTES, mapping flattened to map_* columns', () => {
  assert.equal(BANK_MAX_TEXT_BYTES, MAX_TEXT_BYTES);
  assert.equal(R15_TOOLS.bank_import_preview[1].text.maxLength, MAX_TEXT_BYTES);
  assert.match(R15_TOOLS.bank_import_commit[0], new RegExp(String(MAX_TEXT_BYTES)));
  assert.deepEqual(Object.keys(R15_TOOLS.bank_import_preview[1].mapping.properties).filter((k) => MAPPING_FIELDS.includes(k)), MAPPING_FIELDS);
  const p = toRestCall('bank_import_preview', { bank_account_id: 2, text: STMT, format: 'qfx', filename: 'Chase.QFX', mapping: { amount: 6, payee: 3, flip: true, has_header: false, date_format: 'mdy' } });
  assert.deepEqual(p.body, { run: true, action: 'preview', params: { bank_account_id: 2, text: STMT, statement_format: 'ofx', filename: 'Chase.QFX', map_payee: 3, map_amount: 6, map_date_format: 'mdy', map_flip: '1', has_header: '0' } });
  assert.equal(toRestCall('bank_import_preview', { bank_account_id: 2, text: STMT }).body.params.statement_format, 'auto', 'the field is statement_format: ?format= is the page output format');
  const c = toRestCall('bank_import_commit', { bank_account_id: 2, text: STMT, skip_errors: true, confirm: true });
  assert.deepEqual([c.body.action, c.body.params.text, c.body.params.skip_errors], ['commit', STMT, '1']);
  const big = 'x'.repeat(MAX_TEXT_BYTES - 1) + 'é'; // one char over in bytes, under in chars
  for (const n of ['bank_import_preview', 'bank_import_commit']) {
    assert.equal(JSON.parse(toRestCall(n, { bank_account_id: 1, text: big, confirm: true }).local.content[0].text).error, 'text_too_large', n);
    assert.equal(JSON.parse(toRestCall(n, { bank_account_id: 1, text: '  ', confirm: true }).local.content[0].text).error, 'text_required', n);
  }
  assert.equal(toRestCall('bank_import_preview', { bank_account_id: 1, text: 'x'.repeat(MAX_TEXT_BYTES) }).local, undefined, 'exactly the cap is allowed');
});

test('rules: auto_add and active are sent only when set, as the page reads them', () => {
  const s = toRestCall('bank_rule_save', { account_id: 9, contains: 'shell', direction: 'out', confirm: true });
  assert.deepEqual(s.body.params, { account_id: 9, contains: 'shell', direction: 'out' });
  assert.equal(toRestCall('bank_rule_save', { id: 4, account_id: 9, contains: 'x', auto_add: true, active: false, confirm: true }).body.params.auto_add, '1');
  assert.equal(toRestCall('bank_rule_save', { id: 4, account_id: 9, contains: 'x', active: false, confirm: true }).body.params.active, '0', 'false turns a rule off (a missing field keeps it on)');
  assert.equal(toRestCall('bank_reconcile_finish', { reconciliation_id: 5, confirm: true }).body.params.adjust, undefined);
  assert.deepEqual(toRestCall('bank_reconcile_tick', { reconciliation_id: 5, tick: [11, 12], listed: [11, 12, 13], confirm: true }).body.params, { reconciliation_id: 5, tick: [11, 12], listed: [11, 12, 13] });
});

test('r15 inputSchemas are valid JSON-schema objects', () => {
  for (const t of MCP_TOOLS.filter((x) => NAMES.includes(x.name))) {
    const s = t.inputSchema;
    assert.equal(s.type, 'object', t.name);
    assert.equal(s.additionalProperties, false, t.name);
    for (const r of s.required) assert.ok(r in s.properties, `${t.name}: required ${r} is a property`);
    for (const [k, p] of Object.entries(s.properties)) assert.ok(p && typeof p === 'object' && (p.type || p.enum), `${t.name}.${k} has a type`);
    assert.ok('project' in s.properties && 'project_domain' in s.properties, `${t.name} takes project/project_domain`);
    if (NEEDS_CONFIRM.includes(t.name)) assert.ok(s.required.includes('confirm'), `${t.name} requires confirm`);
    assert.ok(t.description.length > 20 && t.description.length < 900, `${t.name} description`);
  }
});

test('shapeResult never echoes the statement text back', () => {
  const r = shapeResult({ status: 200, body: { tool: 'books/bank-import', extra: { form: { text: STMT, format: 'auto' }, preview: { counts: { new: 1 } } } } });
  assert.doesNotMatch(r.content[0].text, /SHELL OIL/);
  assert.match(r.content[0].text, /statement text not echoed/);
});

test('summarize: integer cents in / out / net, top payees, categories, months, banks', () => {
  const rows = [
    { posted_on: '2026-08-03', amount_cents: '-4510', payee: 'SHELL  OIL', bank_account_id: 1, bank_name: 'Chase', category: { id: 7, label: '6150 Fuel', source: 'posted' } },
    { posted_on: '2026-08-20', amount_cents: '-1990', payee: 'shell oil', bank_account_id: 2, bank_name: 'Apple Card', category: { id: 7, label: '6150 Fuel', source: 'suggested' } },
    { posted_on: '2026-09-01', amount_cents: '250000', payee: 'CUSTOMER DEPOSIT', bank_account_id: 1, bank_name: 'Chase', category: null },
    { posted_on: '2026-09-02', amount_cents: '-123450', payee: 'ABC SUPPLY', bank_account_id: 1, bank_name: 'Chase', category: null },
  ];
  const s = summarize(rows, { top: 1 });
  assert.deepEqual(s.totals, { lines: 4, in_cents: 250000, out_cents: -129950, net_cents: 120050 });
  assert.deepEqual([s.first_date, s.last_date, s.top, s.payees_total], ['2026-08-03', '2026-09-02', 1, 3]);
  assert.deepEqual(s.top_payees, [{ payee: 'ABC SUPPLY', lines: 1, in_cents: 0, out_cents: -123450, net_cents: -123450 }]);
  assert.deepEqual(summarize(rows).top_payees.map((p) => [p.payee, p.lines, p.out_cents]), [['ABC SUPPLY', 1, -123450], ['SHELL OIL', 2, -6500]]);
  assert.deepEqual(s.top_payees_in.map((p) => p.payee), ['CUSTOMER DEPOSIT']);
  assert.deepEqual(s.by_account.map((a) => [a.account, a.source, a.out_cents]), [['(not categorized)', 'none', -123450], ['6150 Fuel', 'posted', -4510], ['6150 Fuel', 'suggested', -1990]]);
  assert.deepEqual(s.by_month.map((m) => [m.month, m.in_cents, m.out_cents]), [['2026-08', 0, -6500], ['2026-09', 250000, -123450]]);
  assert.deepEqual(s.by_bank.map((b) => [b.bank, b.lines, b.net_cents]), [['Chase', 3, 122040], ['Apple Card', 1, -1990]]);
  assert.equal(summarize([], { top: 500 }).top, 100);
  assert.deepEqual(summarize([]).totals, { lines: 0, in_cents: 0, out_cents: 0, net_cents: 0 });
});

test('stdio server: a bank write without confirm never reaches the REST caller; a preview does, once', async () => {
  const calls = [];
  const server = buildStdioServer(async (rest) => { calls.push(rest); return { status: 200, body: { ok: true, extra: { form: { text: STMT } } } }; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const refused = await client.callTool({ name: 'bank_import_commit', arguments: { bank_account_id: 1, text: STMT } });
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 0);
  const pv = await client.callTool({ name: 'bank_import_preview', arguments: { bank_account_id: 1, text: STMT } });
  assert.equal(pv.isError, false);
  assert.doesNotMatch(pv.content[0].text, /SHELL OIL/);
  assert.deepEqual(calls.map((c) => [c.path, c.body.action]), [['/api/v1/tools/books/bank-import', 'preview']]);
  await client.close(); await server.close();
});
