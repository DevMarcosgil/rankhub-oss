// Google Sheets native node (google.sheets) — n8n parity Wave 3, second half.
// All Google traffic is a MOCKED Sheets v4 HTTP API (in-memory). No live Google calls,
// no real spreadsheet is ever touched. The stack under test is the real one:
// engine -> node-registry google.sheets -> flows/google-sheets adapter -> integrations/sheets client -> fake http.

import test from 'node:test';
import assert from 'node:assert/strict';
import { executeWorkflow } from '../src/flows/engine.js';
import { createGoogleSheetsAdapter, valuesToItems, itemsToRows } from '../src/flows/google-sheets.js';
import { importN8nWorkflowJson } from '../src/flows/n8n-interop.js';
import { listNodeCatalog } from '../src/flows/node-registry.js';

const SCOPE = { workspaceId: 42, projectId: 22, userId: 7 };
const LIVE_ENV = { RANKHUB_FLOWS: '1', FLOWS_EXTERNAL_LIVE_ENABLED: '1' };
const DARK_ENV = { RANKHUB_FLOWS: '1', FLOWS_EXTERNAL_LIVE_ENABLED: '0' };

// ---------------------------------------------------------------------------
// Fake Sheets v4 HTTP API (in-memory grids; Google-shaped errors)
// ---------------------------------------------------------------------------
function colToIdx(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function idxToCol(i) {
  let n = i + 1; let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function parseRange(range) {
  let tab = null; let a1 = null;
  const q = String(range).match(/^'((?:[^']|'')+)'(!([\s\S]*))?$/);
  if (q) { tab = q[1].replace(/''/g, "'"); a1 = q[3] || null; } else {
    const bang = String(range).indexOf('!');
    if (bang >= 0) { tab = String(range).slice(0, bang); a1 = String(range).slice(bang + 1); } else { tab = String(range); }
  }
  let r1 = 0; let c1 = 0; let r2 = Infinity; let c2 = Infinity;
  if (a1) {
    const m = a1.match(/^([A-Z]+)?(\d+)?:?([A-Z]+)?(\d+)?$/i);
    if (m) {
      if (m[1]) c1 = colToIdx(m[1].toUpperCase());
      if (m[2]) r1 = Number(m[2]) - 1;
      if (m[3]) c2 = colToIdx(m[3].toUpperCase());
      if (m[4]) r2 = Number(m[4]) - 1;
      if (!m[3] && m[1]) c2 = c1;
      if (!m[4] && m[2] && !m[3]) r2 = r1;
    }
  }
  return { tab, r1, c1, r2, c2 };
}

function createFakeSheetsHttp() {
  const spreadsheets = new Map();
  const calls = [];
  let seq = 0;
  let nextSheetId = 1;

  function makeSpreadsheet(title) {
    seq += 1;
    const ss = { id: `fake-ss-${seq}`, title: String(title || 'Untitled'), sheets: new Map() };
    ss.sheets.set('Sheet1', { sheetId: 0, rows: [] });
    spreadsheets.set(ss.id, ss);
    return ss;
  }
  function respond(status, body) {
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body };
  }
  function err(status, message) {
    return respond(status, { error: { code: status, message, status: status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT' } });
  }
  function getSheet(ss, range) {
    const p = parseRange(range);
    const sheet = ss.sheets.get(p.tab);
    if (!sheet) return { error: err(400, `Unable to parse range: ${range}`) };
    return { sheet, p };
  }
  function readRange(sheet, p) {
    const out = [];
    const lastRow = Math.min(p.r2, sheet.rows.length - 1);
    for (let r = p.r1; r <= lastRow; r += 1) {
      const row = sheet.rows[r] || [];
      const cells = [];
      const lastCol = Math.min(p.c2, row.length - 1);
      for (let c = p.c1; c <= lastCol; c += 1) cells.push(row[c] ?? '');
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      out.push(cells);
    }
    while (out.length && out[out.length - 1].length === 0) out.pop();
    return out;
  }
  function writeRange(sheet, p, values) {
    values.forEach((rowVals, ri) => {
      const r = p.r1 + ri;
      while (sheet.rows.length <= r) sheet.rows.push([]);
      rowVals.forEach((v, ci) => {
        const c = p.c1 + ci;
        while (sheet.rows[r].length <= c) sheet.rows[r].push('');
        sheet.rows[r][c] = v === null || v === undefined ? '' : String(v);
      });
    });
  }

  async function http(url, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    calls.push({ method, url: String(url) });
    const u = new URL(String(url));
    const path = decodeURIComponent(u.pathname);
    const body = opts.body ? JSON.parse(opts.body) : null;

    if (path === '/v4/spreadsheets' && method === 'POST') {
      const ss = makeSpreadsheet(body?.properties?.title);
      return respond(200, { spreadsheetId: ss.id, properties: { title: ss.title }, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${ss.id}/edit` });
    }
    const m = path.match(/^\/v4\/spreadsheets\/([^/:]+)((?::[^/]+)?(?:\/[\s\S]*)?)$/);
    if (!m) return err(404, 'Unknown path');
    const ss = spreadsheets.get(m[1]);
    if (!ss) return err(404, 'Requested entity was not found.');
    const rest = m[2] || '';

    if (rest === '' && method === 'GET') {
      return respond(200, {
        properties: { title: ss.title },
        sheets: Array.from(ss.sheets.entries()).map(([title, s]) => ({ properties: { title, sheetId: s.sheetId, gridProperties: { rowCount: Math.max(s.rows.length, 1), columnCount: 26 } } })),
      });
    }
    if (rest === ':batchUpdate' && method === 'POST') {
      const replies = [];
      for (const req of body?.requests || []) {
        if (req.addSheet) {
          const title = req.addSheet.properties?.title;
          if (ss.sheets.has(title)) return err(400, `A sheet with the name "${title}" already exists. Please enter another name.`);
          const sheetId = nextSheetId; nextSheetId += 1;
          ss.sheets.set(title, { sheetId, rows: [] });
          replies.push({ addSheet: { properties: { title, sheetId } } });
        }
      }
      return respond(200, { replies });
    }
    if (rest === '/values:batchUpdate' && method === 'POST') {
      let total = 0;
      for (const d of body?.data || []) {
        const g = getSheet(ss, d.range);
        if (g.error) return g.error;
        writeRange(g.sheet, g.p, d.values || []);
        total += (d.values || []).reduce((a, r) => a + r.length, 0);
      }
      return respond(200, { totalUpdatedCells: total });
    }
    const vm = rest.match(/^\/values\/(.+)$/);
    if (vm) {
      const tail = vm[1];
      if (tail.endsWith(':append') && method === 'POST') {
        const range = tail.slice(0, -':append'.length);
        const g = getSheet(ss, range);
        if (g.error) return g.error;
        let last = -1;
        g.sheet.rows.forEach((row, i) => { if (row.some((c) => String(c ?? '') !== '')) last = i; });
        const start = last + 1;
        (body?.values || []).forEach((rowVals, ri) => {
          const r = start + ri;
          while (g.sheet.rows.length <= r) g.sheet.rows.push([]);
          rowVals.forEach((v, ci) => { g.sheet.rows[r][ci] = v === null || v === undefined ? '' : String(v); });
        });
        return respond(200, { updates: { updatedRange: range, updatedRows: (body?.values || []).length } });
      }
      if (tail.endsWith(':clear') && method === 'POST') {
        const range = tail.slice(0, -':clear'.length);
        const g = getSheet(ss, range);
        if (g.error) return g.error;
        const r2 = Math.min(g.p.r2, g.sheet.rows.length - 1);
        for (let r = g.p.r1; r <= r2; r += 1) {
          const row = g.sheet.rows[r] || [];
          const c2 = Math.min(g.p.c2, row.length - 1);
          for (let c = g.p.c1; c <= c2; c += 1) row[c] = '';
        }
        return respond(200, { clearedRange: range });
      }
      if (method === 'GET') {
        const g = getSheet(ss, tail);
        if (g.error) return g.error;
        return respond(200, { range: tail, majorDimension: 'ROWS', values: readRange(g.sheet, g.p) });
      }
      if (method === 'PUT') {
        const g = getSheet(ss, tail);
        if (g.error) return g.error;
        writeRange(g.sheet, g.p, body?.values || []);
        return respond(200, { updatedRange: tail, updatedRows: (body?.values || []).length });
      }
    }
    return err(404, 'Unknown path');
  }

  return {
    http,
    calls,
    spreadsheets,
    makeSpreadsheet,
    seed(spreadsheetId, tab, rows) {
      const ss = spreadsheets.get(spreadsheetId);
      if (!ss.sheets.has(tab)) { const sheetId = nextSheetId; nextSheetId += 1; ss.sheets.set(tab, { sheetId, rows: [] }); }
      ss.sheets.get(tab).rows = rows.map((r) => r.map((c) => String(c ?? '')));
    },
    grid(spreadsheetId, tab) {
      return spreadsheets.get(spreadsheetId).sheets.get(tab).rows.map((r) => [...r]);
    },
  };
}

function makeAdapter(fake, seen = {}) {
  return createGoogleSheetsAdapter({
    http: fake.http,
    token: async () => 'fake-token',
    clientFor: (workspaceId) => { seen.workspaceId = workspaceId; return undefined; },
  });
}

function sheetsWorkflow(parameters, { live = 1, continueOnFail = false } = {}) {
  return {
    id: 77,
    external_live_enabled: live,
    graph: {
      nodes: [
        { id: '1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: '2', name: 'Sheets', type: 'google.sheets', parameters, continueOnFail },
      ],
      connections: { Start: { main: [[{ node: 'Sheets', type: 'main', index: 0 }]] } },
    },
  };
}
async function runSheets(parameters, { input = [{ json: {} }], env = LIVE_ENV, adapter, continueOnFail = false } = {}) {
  return executeWorkflow({
    workflow: sheetsWorkflow(parameters, { continueOnFail }),
    input,
    scope: SCOPE,
    env,
    googleSheetsAdapter: adapter,
  });
}

// ---------------------------------------------------------------------------
// Pure row-mapping helpers
// ---------------------------------------------------------------------------
test('valuesToItems: first row is the header; empty rows skipped; short rows padded', () => {
  const { headers, items } = valuesToItems([
    ['Name', 'Email', 'Phone'],
    ['Ann', 'ann@x.com', '111'],
    [],
    ['Bob', 'bob@x.com'],
    ['', '', ''],
    ['Cid', 'cid@x.com', '333'],
  ]);
  assert.deepEqual(headers, ['Name', 'Email', 'Phone']);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], { Name: 'Ann', Email: 'ann@x.com', Phone: '111' });
  assert.deepEqual(items[1], { Name: 'Bob', Email: 'bob@x.com', Phone: '' });
});

test('valuesToItems: empty sheet and header-only sheet yield zero items', () => {
  assert.deepEqual(valuesToItems([]).items, []);
  assert.deepEqual(valuesToItems([['A', 'B']]).items, []);
});

test('itemsToRows: cells follow the sheet header order, not the item key order', () => {
  const { rows } = itemsToRows(
    [{ Phone: '111', Name: 'Ann', Email: 'ann@x.com', Extra: 'ignored' }],
    ['Name', 'Email', 'Phone'],
  );
  assert.deepEqual(rows, [['Ann', 'ann@x.com', '111']]);
});

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------
test('read: rows come back as items keyed by the header row', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [
    ['Name', 'Email', 'Phone'],
    ['Ann', 'ann@x.com', '111'],
    ['Bob', 'bob@x.com', '222'],
  ]);
  const res = await runSheets(
    { operation: 'read', spreadsheet_id: ss.id, sheet_name: 'Leads', credential_ref: 'workspace-google' },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res.status, 'succeeded');
  const out = res.run_data.Sheets[0].outputs[0];
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].json, { Name: 'Ann', Email: 'ann@x.com', Phone: '111' });
  assert.deepEqual(out[1].json, { Name: 'Bob', Email: 'bob@x.com', Phone: '222' });
});

test('read: header-only sheet returns zero items and does not error', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Empty');
  fake.seed(ss.id, 'Sheet1', [['Name', 'Email']]);
  const res = await runSheets(
    { operation: 'read', spreadsheet_id: ss.id, sheet_name: 'Sheet1' },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.run_data.Sheets[0].outputs[0], []);
});

test('read: missing sheet fails as a node error and the engine survives', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  const res = await runSheets(
    { operation: 'read', spreadsheet_id: ss.id, sheet_name: 'NoSuchTab' },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res.status, 'failed');
  assert.equal(res.error_node_id, '2');
  assert.match(res.error_message, /Unable to parse range|sheet_not_found/i);
  assert.equal(res.run_data.Sheets[0].status, 'failed');
});

test('read: missing sheet with continueOnFail emits an error item and the run completes', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  const res = await runSheets(
    { operation: 'read', spreadsheet_id: ss.id, sheet_name: 'Nope' },
    { adapter: makeAdapter(fake), continueOnFail: true },
  );
  assert.equal(res.status, 'succeeded');
  // Engine contract for continueOnFail: the node records status 'failed' + the error, and an
  // error item ({ json: { error, failed_node } }) flows to downstream nodes (none here).
  assert.equal(res.run_data.Sheets[0].status, 'failed');
  assert.match(res.run_data.Sheets[0].error, /Unable to parse range|sheet_not_found/i);
});

// ---------------------------------------------------------------------------
// Append
// ---------------------------------------------------------------------------
test('append: rows land after the last data row, in header order', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [
    ['Name', 'Email', 'Phone'],
    ['Ann', 'ann@x.com', '111'],
  ]);
  const res = await runSheets(
    { operation: 'append', spreadsheet_id: ss.id, sheet_name: 'Leads' },
    {
      adapter: makeAdapter(fake),
      input: [
        { json: { Phone: '222', Name: 'Bob', Email: 'bob@x.com' } },
        { json: { Name: 'Cid', Email: 'cid@x.com', Phone: '333' } },
      ],
    },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [
    ['Name', 'Email', 'Phone'],
    ['Ann', 'ann@x.com', '111'],
    ['Bob', 'bob@x.com', '222'],
    ['Cid', 'cid@x.com', '333'],
  ]);
  const out = res.run_data.Sheets[0].outputs[0];
  assert.equal(out[0].json.google_sheets.appended_rows, 2);
});

test('append: column_map expressions resolve per item', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [['Name', 'Email']]);
  const res = await runSheets(
    {
      operation: 'append', spreadsheet_id: ss.id, sheet_name: 'Leads',
      column_map: { Name: '{{ $json.full_name }}', Email: '{{ $json.contact.email }}' },
    },
    { adapter: makeAdapter(fake), input: [{ json: { full_name: 'Dee', contact: { email: 'dee@x.com' } } }] },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [['Name', 'Email'], ['Dee', 'dee@x.com']]);
});

// ---------------------------------------------------------------------------
// Update by key
// ---------------------------------------------------------------------------
test('update: only rows whose key matches are rewritten; unmatched keys reported', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [
    ['Name', 'Email', 'Status'],
    ['Ann', 'ann@x.com', 'new'],
    ['Bob', 'bob@x.com', 'new'],
  ]);
  const res = await runSheets(
    { operation: 'update', spreadsheet_id: ss.id, sheet_name: 'Leads', key_column: 'Email' },
    {
      adapter: makeAdapter(fake),
      input: [
        { json: { Email: 'bob@x.com', Status: 'called' } },
        { json: { Email: 'ghost@x.com', Status: 'called' } },
      ],
    },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [
    ['Name', 'Email', 'Status'],
    ['Ann', 'ann@x.com', 'new'],
    ['Bob', 'bob@x.com', 'called'],
  ]);
  const meta = res.run_data.Sheets[0].outputs[0][0].json.google_sheets;
  assert.equal(meta.updated_rows, 1);
  assert.deepEqual(meta.unmatched_keys, ['ghost@x.com']);
});

test('append_or_update: unmatched items are appended as new rows', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [
    ['Name', 'Email', 'Status'],
    ['Ann', 'ann@x.com', 'new'],
  ]);
  const res = await runSheets(
    { operation: 'append_or_update', spreadsheet_id: ss.id, sheet_name: 'Leads', key_column: 'Email' },
    {
      adapter: makeAdapter(fake),
      input: [
        { json: { Name: 'Ann', Email: 'ann@x.com', Status: 'done' } },
        { json: { Name: 'Eli', Email: 'eli@x.com', Status: 'new' } },
      ],
    },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [
    ['Name', 'Email', 'Status'],
    ['Ann', 'ann@x.com', 'done'],
    ['Eli', 'eli@x.com', 'new'],
  ]);
});

test('update: unknown key column is a node error, not a silent pass', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [['Name', 'Email'], ['Ann', 'ann@x.com']]);
  const res = await runSheets(
    { operation: 'update', spreadsheet_id: ss.id, sheet_name: 'Leads', key_column: 'Nope' },
    { adapter: makeAdapter(fake), input: [{ json: { Nope: 'x' } }] },
  );
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /key_column_not_found/);
});

// ---------------------------------------------------------------------------
// Clear / create
// ---------------------------------------------------------------------------
test('clear: keep_header clears data rows only; full clear wipes the header too', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [['Name', 'Email'], ['Ann', 'ann@x.com'], ['Bob', 'bob@x.com']]);
  const res1 = await runSheets(
    { operation: 'clear', spreadsheet_id: ss.id, sheet_name: 'Leads', keep_header: true },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res1.status, 'succeeded');
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [['Name', 'Email'], ['', ''], ['', '']]);

  fake.seed(ss.id, 'Leads', [['Name', 'Email'], ['Ann', 'ann@x.com']]);
  const res2 = await runSheets(
    { operation: 'clear', spreadsheet_id: ss.id, sheet_name: 'Leads', keep_header: false },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res2.status, 'succeeded');
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [['', ''], ['', '']]);
});

test('create_spreadsheet + create_sheet: ids flow back as items', async () => {
  const fake = createFakeSheetsHttp();
  const adapter = makeAdapter(fake);
  const created = await runSheets(
    { operation: 'create_spreadsheet', spreadsheet_title: 'Flow Output' },
    { adapter },
  );
  assert.equal(created.status, 'succeeded');
  const meta = created.run_data.Sheets[0].outputs[0][0].json.google_sheets;
  assert.ok(meta.spreadsheet_id);
  assert.equal(meta.title, 'Flow Output');

  const sheetRes = await runSheets(
    { operation: 'create_sheet', spreadsheet_id: meta.spreadsheet_id, sheet_name: 'Jobs' },
    { adapter },
  );
  assert.equal(sheetRes.status, 'succeeded');
  assert.ok(fake.spreadsheets.get(meta.spreadsheet_id).sheets.has('Jobs'));
});

test('create_sheet: duplicate tab name surfaces as a node error', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  const res = await runSheets(
    { operation: 'create_sheet', spreadsheet_id: ss.id, sheet_name: 'Sheet1' },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /already exists/);
});

// ---------------------------------------------------------------------------
// Ship-dark gate + credential reference
// ---------------------------------------------------------------------------
test('dark mode: no Google call is made and the output is a dry-run preview', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [['Name'], ['Ann']]);
  const res = await runSheets(
    { operation: 'append', spreadsheet_id: ss.id, sheet_name: 'Leads' },
    { adapter: makeAdapter(fake), env: DARK_ENV, input: [{ json: { Name: 'Bob' } }] },
  );
  assert.equal(res.status, 'succeeded');
  assert.equal(fake.calls.length, 0);
  const out = res.run_data.Sheets[0].outputs[0][0].json;
  assert.equal(out.google_sheets_status, 'dark_dry_run_blocked');
  assert.equal(out.live_call_made, false);
  assert.deepEqual(fake.grid(ss.id, 'Leads'), [['Name'], ['Ann']]);
});

test('credential_ref is carried as a reference only and resolution hits the workspace connection', async () => {
  const fake = createFakeSheetsHttp();
  const ss = fake.makeSpreadsheet('Jobs');
  fake.seed(ss.id, 'Leads', [['Name'], ['Ann']]);
  const seen = {};
  const res = await runSheets(
    { operation: 'read', spreadsheet_id: ss.id, sheet_name: 'Leads', credential_ref: 'owner-google' },
    { adapter: makeAdapter(fake, seen) },
  );
  assert.equal(res.status, 'succeeded');
  assert.equal(seen.workspaceId, SCOPE.workspaceId);
  assert.ok(fake.calls.length > 0);
  assert.ok(fake.calls.every((c) => !String(c.url).includes('owner-google')));
});

test('missing spreadsheet_id is a node error for sheet operations', async () => {
  const fake = createFakeSheetsHttp();
  const res = await runSheets(
    { operation: 'read', sheet_name: 'Leads' },
    { adapter: makeAdapter(fake) },
  );
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /spreadsheet_id_required/);
});

// ---------------------------------------------------------------------------
// Registry / builder catalog
// ---------------------------------------------------------------------------
test('catalog: google.sheets is registered with a complete builder params schema', () => {
  const entry = listNodeCatalog().find((n) => n.type === 'google.sheets');
  assert.ok(entry, 'google.sheets missing from catalog');
  const keys = entry.params.map((p) => p.key);
  for (const k of ['operation', 'spreadsheet_id', 'sheet_name', 'key_column', 'value_input_option', 'credential_ref']) {
    assert.ok(keys.includes(k), `params schema missing ${k}`);
  }
  const op = entry.params.find((p) => p.key === 'operation');
  assert.deepEqual(op.options, ['read', 'append', 'update', 'append_or_update', 'clear', 'create_spreadsheet', 'create_sheet']);
});

// ---------------------------------------------------------------------------
// n8n interop translation
// ---------------------------------------------------------------------------
test('interop: n8n googleSheets v4 node imports as an enabled google.sheets node', () => {
  const imported = importN8nWorkflowJson({
    name: 'Sheets sync',
    nodes: [
      { id: 't1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', position: [100, 100], parameters: {} },
      {
        id: 's1', name: 'Append lead', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.2, position: [340, 100],
        parameters: {
          documentId: { __rl: true, value: 'https://docs.google.com/spreadsheets/d/ABC123_x-Z/edit#gid=0', mode: 'url' },
          sheetName: { __rl: true, value: 'gid=0', mode: 'list', cachedResultName: 'Leads' },
          operation: 'append',
          columns: { mappingMode: 'autoMapInputData', matchingColumns: [], schema: [] },
          options: { cellFormat: 'USER_ENTERED' },
        },
        credentials: { googleSheetsOAuth2Api: { id: 'cred1', name: 'Owner Google' } },
      },
    ],
    connections: { Start: { main: [[{ node: 'Append lead', type: 'main', index: 0 }]] } },
  });
  const node = imported.graph.nodes.find((n) => n.name === 'Append lead');
  assert.equal(node.type, 'google.sheets');
  assert.equal(node.disabled, false);
  assert.equal(node.parameters.spreadsheet_id, 'ABC123_x-Z');
  assert.equal(node.parameters.sheet_name, 'Leads');
  assert.equal(node.parameters.operation, 'append');
  assert.equal(node.parameters.credential_ref, 'Owner Google');
  assert.equal(imported.unsupported_nodes.length, 0);
});

test('interop: n8n update with matchingColumns yields key_column; spreadsheet create maps to create_spreadsheet', () => {
  const imported = importN8nWorkflowJson({
    name: 'Sheets update',
    nodes: [
      {
        id: 's1', name: 'Update lead', type: 'n8n-nodes-base.googleSheets', typeVersion: 4, position: [100, 100],
        parameters: {
          resource: 'sheetWithinDocument',
          operation: 'update',
          documentId: { __rl: true, value: 'XYZ789', mode: 'id' },
          sheetName: { __rl: true, value: 'Leads', mode: 'list', cachedResultName: 'Leads' },
          columns: { mappingMode: 'defineBelow', matchingColumns: ['Email'], value: { Status: '={{ $json.status }}' }, schema: [] },
        },
      },
      {
        id: 's2', name: 'New book', type: 'n8n-nodes-base.googleSheets', typeVersion: 4, position: [340, 100],
        parameters: { resource: 'spreadsheet', operation: 'create', options: { title: 'Fresh Book' } },
      },
    ],
    connections: {},
  });
  const upd = imported.graph.nodes.find((n) => n.name === 'Update lead');
  assert.equal(upd.parameters.operation, 'update');
  assert.equal(upd.parameters.key_column, 'Email');
  assert.deepEqual(upd.parameters.column_map, { Status: '{{ $json.status }}' });
  const crt = imported.graph.nodes.find((n) => n.name === 'New book');
  assert.equal(crt.parameters.operation, 'create_spreadsheet');
  assert.equal(crt.parameters.spreadsheet_title, 'Fresh Book');
});
