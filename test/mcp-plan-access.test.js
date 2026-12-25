// Plan access MCP tools (plan-api-access): field_plan_upload_link and field_plan_sheet. DB-free: names, mapping, schemas, descriptions,
// and the image block through the stdio server (in-memory transport) and through bin/rankhub-mcp.js restCall with a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCanvas } from '@napi-rs/canvas';
import { MCP_TOOLS, PLAN_ACCESS_TOOLS, PLAN_TOOLS, toRestCall, shapeResult, imageResult, SHEET_META_HEADER } from '../src/api/mcp-tools.js';
import { buildStdioServer, restCall } from '../bin/rankhub-mcp.js';

const NAMES = ['field_plan_upload_link', 'field_plan_sheet'];

test('names are unique, in MCP_TOOLS once, and do not touch the PLAN_TOOLS block', () => {
  assert.deepEqual(Object.keys(PLAN_ACCESS_TOOLS), NAMES);
  const all = MCP_TOOLS.map((t) => t.name);
  assert.equal(new Set(all).size, all.length, 'duplicate MCP tool name');
  for (const n of NAMES) { assert.equal(all.filter((x) => x === n).length, 1, n); assert.equal(n in PLAN_TOOLS, false, n); }
  assert.deepEqual(all.slice(-2), NAMES, 'the access tools are the last block');
});

test('schemas: required lists and shapes', () => {
  const t = Object.fromEntries(MCP_TOOLS.filter((x) => NAMES.includes(x.name)).map((x) => [x.name, x]));
  assert.deepEqual(t.field_plan_upload_link.inputSchema.required.sort(), ['confirm', 'job_id']);
  assert.deepEqual(t.field_plan_sheet.inputSchema.required, ['page_id']);
  assert.equal(t.field_plan_sheet.inputSchema.properties.region.type, 'array');
  assert.equal(t.field_plan_sheet.inputSchema.properties.region.minItems, 4);
  assert.equal(t.field_plan_sheet.inputSchema.properties.region.maxItems, 4);
  assert.equal(t.field_plan_sheet.annotations.readOnlyHint, true);
  assert.equal(t.field_plan_upload_link.annotations.readOnlyHint, false);
  for (const x of Object.values(t)) { assert.equal(x.inputSchema.additionalProperties, false); for (const r of x.inputSchema.required) assert.ok(r in x.inputSchema.properties, r); }
});

test('field_plan_upload_link refuses without confirm and posts to the job upload-link route with it', () => {
  for (const confirm of [undefined, false, 'true', 1]) {
    const r = toRestCall('field_plan_upload_link', { job_id: 12, confirm });
    assert.ok(r.local?.isError, `confirm=${String(confirm)}`);
    assert.match(r.local.content[0].text, /confirm_required/);
    assert.equal(r.path, undefined);
  }
  assert.deepEqual(toRestCall('field_plan_upload_link', { job_id: 12, confirm: true }), { method: 'POST', path: '/api/v1/field/jobs/12/upload-link', body: {} });
});

test('field_plan_sheet maps to GET image with region and max_edge, marked binary', () => {
  assert.deepEqual(toRestCall('field_plan_sheet', { page_id: 41 }), { method: 'GET', path: '/api/v1/field/plan/pages/41/image', binary: 'image' });
  const r = toRestCall('field_plan_sheet', { page_id: 41, region: [10, 20.5, 300, 400], max_edge: 2000 });
  assert.equal(r.method, 'GET'); assert.equal(r.binary, 'image');
  const u = new URL(`http://x${r.path}`);
  assert.equal(u.pathname, '/api/v1/field/plan/pages/41/image');
  assert.equal(u.searchParams.get('region'), '10,20.5,300,400');
  assert.equal(u.searchParams.get('max_edge'), '2000');
  assert.equal(new URL(`http://x${toRestCall('field_plan_sheet', { page_id: 41, region: '1,2,3,4' }).path}`).searchParams.get('region'), '1,2,3,4');
});

test('descriptions follow the tool-design rules and are true to the code', () => {
  const link = PLAN_ACCESS_TOOLS.field_plan_upload_link[0];
  const sheet = PLAN_ACCESS_TOOLS.field_plan_sheet[0];
  assert.match(link, /30 minutes/); assert.match(link, /confirm=true/); assert.match(link, /measure_id/);
  assert.match(link, /cannot POST a file yourself/); assert.match(link, /hand the upload_url to the person/);
  assert.match(link, /poll field_plan/i); assert.match(link, /ready/);
  assert.match(link, /not single use/); assert.match(link, /Errors:/);
  assert.match(sheet, /page_id/); assert.match(sheet, /region/); assert.match(sheet, /1568/); assert.match(sheet, /4000/);
  assert.match(sheet, /image block/); assert.match(sheet, /never estimate/); assert.match(sheet, /Errors/); assert.match(sheet, /not_ready/);
});

// A real JPEG so the base64 round trip is checked end to end.
async function jpeg() {
  const c = createCanvas(40, 20);
  const ctx = c.getContext('2d'); ctx.fillStyle = '#f00'; ctx.fillRect(0, 0, 40, 20);
  return c.encode('jpeg', 80);
}
const META = { page_id: 41, page_no: 3, page_count: 12, image_px: [40, 20], region_pt: [0, 0, 20, 10], sheet_size_pt: [20, 10], rotation: 0, raster_px_per_pt: 2, scale: '1/4in = 1ft', pdf_scales: [] };

test('imageResult only applies to a 200 image answer for a binary rest call', async () => {
  const bytes = await jpeg();
  const rest = { method: 'GET', path: '/x', binary: 'image' };
  const ok = imageResult(rest, 200, 'image/jpeg', bytes, encodeURIComponent(JSON.stringify(META)));
  assert.equal(ok.status, 200); assert.equal(ok.image.mimeType, 'image/jpeg'); assert.deepEqual(Buffer.from(ok.image.data, 'base64'), bytes); assert.deepEqual(ok.meta, META);
  assert.equal(imageResult(rest, 404, 'image/jpeg', bytes, ''), null);
  assert.equal(imageResult(rest, 200, 'application/json', bytes, ''), null);
  assert.equal(imageResult({ method: 'GET', path: '/x' }, 200, 'image/jpeg', bytes, ''), null);
  assert.equal(imageResult(rest, 200, 'image/jpeg', bytes, 'not%20json').meta, null);
});

test('shapeResult turns an image answer into an MCP image block plus a text block; errors stay JSON text', async () => {
  const bytes = await jpeg();
  const r = shapeResult(imageResult({ binary: 'image' }, 200, 'image/jpeg', bytes, encodeURIComponent(JSON.stringify(META))));
  assert.equal(r.isError, false);
  assert.equal(r.content.length, 2);
  assert.equal(r.content[0].type, 'image'); assert.equal(r.content[0].mimeType, 'image/jpeg');
  assert.deepEqual(Buffer.from(r.content[0].data, 'base64'), bytes);
  assert.equal(r.content[1].type, 'text');
  const info = JSON.parse(r.content[1].text);
  assert.equal(info.page_no, 3); assert.equal(info.page_count, 12); assert.deepEqual(info.image_px, [40, 20]); assert.equal(info.scale, '1/4in = 1ft');
  const err = shapeResult({ status: 404, body: { error: 'not_ready', message: 'poll' } });
  assert.equal(err.isError, true); assert.equal(err.content[0].type, 'text'); assert.match(err.content[0].text, /not_ready/);
});

async function connect(call) {
  const server = buildStdioServer(call);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('stdio server: field_plan_sheet reaches the client as an image block (injected call)', async () => {
  const bytes = await jpeg();
  const calls = [];
  const { client, close } = await connect(async (rest) => { calls.push(rest); return imageResult(rest, 200, 'image/jpeg', bytes, encodeURIComponent(JSON.stringify(META))); });
  const r = await client.callTool({ name: 'field_plan_sheet', arguments: { page_id: 41, region: [0, 0, 20, 10], max_edge: 800 } });
  assert.equal(r.isError, false);
  assert.equal(r.content[0].type, 'image'); assert.equal(r.content[0].mimeType, 'image/jpeg');
  assert.deepEqual(Buffer.from(r.content[0].data, 'base64'), bytes);
  assert.equal(JSON.parse(r.content[1].text).page_no, 3);
  assert.equal(calls.length, 1); assert.equal(calls[0].binary, 'image');
  const tools = await client.listTools();
  assert.ok(tools.tools.some((t) => t.name === 'field_plan_sheet') && tools.tools.some((t) => t.name === 'field_plan_upload_link'));
  await close();
});

test('stdio proxy: restCall base64-encodes an image answer from fetch, and passes errors through as JSON', async () => {
  const bytes = await jpeg();
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.includes('/pages/41/')) return new Response(bytes, { status: 200, headers: { 'content-type': 'image/jpeg', [SHEET_META_HEADER]: encodeURIComponent(JSON.stringify(META)) } });
    return new Response(JSON.stringify({ error: 'not_ready', message: 'poll field_plan' }), { status: 404, headers: { 'content-type': 'application/json' } });
  };
  const call = (rest) => restCall(rest, { fetchImpl, base: 'http://rh.test', key: 'rh_testtesttesttesttest' });
  const { client, close } = await connect(call);
  const r = await client.callTool({ name: 'field_plan_sheet', arguments: { page_id: 41 } });
  assert.equal(r.content[0].type, 'image'); assert.deepEqual(Buffer.from(r.content[0].data, 'base64'), bytes);
  assert.equal(JSON.parse(r.content[1].text).page_count, 12);
  assert.match(seen[0].init.headers.Accept, /image\/jpeg/);
  const miss = await client.callTool({ name: 'field_plan_sheet', arguments: { page_id: 42 } });
  assert.equal(miss.isError, true); assert.match(miss.content[0].text, /not_ready/);
  await close();
});

test('stdio server: field_plan_upload_link without confirm is an isError result and sends nothing', async () => {
  const calls = [];
  const { client, close } = await connect(async (rest) => { calls.push(rest); return { status: 200, body: { upload_url: 'u' } }; });
  const refused = await client.callTool({ name: 'field_plan_upload_link', arguments: { job_id: 3 } });
  assert.equal(refused.isError, true); assert.equal(calls.length, 0);
  const ok = await client.callTool({ name: 'field_plan_upload_link', arguments: { job_id: 3, confirm: true } });
  assert.equal(ok.isError, false); assert.deepEqual(calls, [{ method: 'POST', path: '/api/v1/field/jobs/3/upload-link', body: {} }]);
  await close();
});

test('N1/N2: the sheet description gives the pixel to point formula with the reply field names, and the real button label', () => {
  const sheet = PLAN_ACCESS_TOOLS.field_plan_sheet[0];
  assert.match(sheet, /region_pt\[0\] \+ px \* \(region_pt\[2\] - region_pt\[0\]\) \/ image_px\[0\]/);
  assert.match(sheet, /image_px/);
  assert.equal(/raster_px_per_pt allows[^.]*divided|divided by raster_px_per_pt/.test(sheet), false);
  assert.match(sheet, /Try the failed sheets again/); assert.equal(/Re-render/i.test(sheet), false);
});
