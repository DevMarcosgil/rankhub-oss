// r14-ops MCP tools (CRM, Field, Books, property management, Concierge). DB-free: mapping and schema checks only, plus
// the stdio server over an in-memory transport with a fake REST caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, R14_TOOLS, toRestCall } from '../src/api/mcp-tools.js';
import { allTools } from '../src/ia.js';
import { buildStdioServer } from '../bin/rankhub-mcp.js';
import { config } from '../src/config.js';
config.crm.callLogTool = true; // GHL-256: crm_call_log is behind CRM_CALL_LOG_TOOL; this file walks every write tool

const KEYS = new Set(allTools().map((t) => `${t.toolkit}/${t.slug}`));
const NAMES = Object.keys(R14_TOOLS);
const WRITES = NAMES.filter((n) => R14_TOOLS[n][3].readOnlyHint === false);
const keyOf = (path) => path.replace(/^\/api\/v1\/tools\//, '');
// Minimal args that satisfy each tool's required list.
const argsFor = (name) => {
  const [, props, required] = R14_TOOLS[name];
  const a = { confirm: true };
  for (const r of required) if (!(r in a)) a[r] = props[r].enum ? props[r].enum[0] : props[r].type === 'integer' ? 1 : props[r].type === 'array' ? [{ account_id: 1, debit: '1' }] : 'x';
  return a;
};

test('r14 tool names are unique across MCP_TOOLS', () => {
  const all = MCP_TOOLS.map((t) => t.name);
  assert.equal(new Set(all).size, all.length, 'duplicate MCP tool name');
  // crm_call_log is listed only when CRM_CALL_LOG_TOOL is on at load time (GHL-256), so it is skipped here.
  for (const n of NAMES.filter((x) => x !== 'crm_call_log')) assert.equal(all.filter((x) => x === n).length, 1, n);
  assert.ok(NAMES.length >= 25);
});

test('every r14 tool maps to POST /api/v1/tools/<key> with a registry key from ia.js', () => {
  for (const n of NAMES) {
    const r = toRestCall(n, argsFor(n));
    assert.ok(r && !r.local, `${n} maps to a REST call`);
    assert.equal(r.method, 'POST', n);
    assert.match(r.path, /^\/api\/v1\/tools\/[a-z0-9-]+\/[a-z0-9-]+$/, n);
    assert.ok(KEYS.has(keyOf(r.path)), `${n}: ${keyOf(r.path)} is not in ia.js allTools()`);
    assert.equal('max_rows' in r.body, false, `${n} keeps max_rows out of the body`);
  }
  for (const report of R14_TOOLS.books_report[1].report.enum) {
    const r = toRestCall('books_report', { report });
    assert.ok(KEYS.has(keyOf(r.path)), `books/${report} is a registry key`);
    assert.equal(r.path, `/api/v1/tools/books/${report}`);
  }
});

test('reads pass filters through params and never run', () => {
  const r = toRestCall('books_report', { report: 'balance-sheet', as_of: '2026-09-30', basis: 'accrual', project: 2, max_rows: 5 });
  assert.deepEqual(r.body, { project: 2, params: { as_of: '2026-09-30', basis: 'accrual' } });
  const j = toRestCall('field_jobs', { status: 'Sold', search: '26-', params: { workflow: 3 } });
  assert.deepEqual(j.body.params, { workflow: 3, status: 'Sold', search: '26-' });
  for (const n of NAMES.filter((x) => !WRITES.includes(x))) {
    const b = toRestCall(n, argsFor(n)).body;
    assert.equal(b.run, undefined, `${n} is a read`);
    assert.equal(b.action, undefined, `${n} presses no button`);
  }
});

test('write tools refuse without confirm=true and press the page button with it', () => {
  assert.deepEqual(WRITES.sort(), ['books_journal_entry', 'books_mark_ar_paid', 'books_record_deposit', 'crm_activity_rule_save', 'crm_association_save', 'crm_auto_company_save', 'crm_brand_voice_build', 'crm_call_log', 'crm_chat_flagged_release', 'crm_chat_widget_save', 'crm_community_import', 'crm_company_import', 'crm_company_list_save', 'crm_company_save', 'crm_contact_import', 'crm_contract_create', 'crm_contract_send', 'crm_contract_template_save', 'crm_conversation_bulk', 'crm_conversation_draft', 'crm_conversation_inbound', 'crm_course_import', 'crm_deal_contact_add', 'crm_deal_file_add', 'crm_deal_follower_add', 'crm_deal_import', 'crm_deal_note_add', 'crm_deal_save', 'crm_deal_task_add', 'crm_deal_task_complete', 'crm_deals_bulk', 'crm_field_file_add', 'crm_field_file_remove', 'crm_field_folder_delete', 'crm_field_folder_save', 'crm_field_rules_save', 'crm_fields_bulk', 'crm_form_add_consent', 'crm_form_bulk_settings', 'crm_form_clone', 'crm_form_from_template', 'crm_form_notifications', 'crm_form_prefill_link', 'crm_form_settings', 'crm_labels_save', 'crm_message_upload_complete', 'crm_message_upload_start', 'crm_object_template_apply', 'crm_panel_book', 'crm_panel_conversation_start', 'crm_panel_link', 'crm_panel_note_add', 'crm_qr_app_save', 'crm_record_import', 'crm_record_link', 'crm_record_list_save', 'crm_record_note_share', 'crm_snippet_folder_save', 'crm_snippet_save', 'crm_task_bulk', 'crm_task_comment_add', 'crm_task_complete', 'crm_task_create', 'crm_team_chat_send', 'email_blocked_domain_add', 'email_blocked_domain_remove', 'email_campaign_autotag', 'email_campaign_save', 'email_campaign_schedule', 'email_campaign_snapshot', 'email_campaign_tag', 'email_sender_verify', 'email_system_email_save', 'email_topic_save', 'field_assembly_delete', 'field_assembly_save', 'field_catalog_batch_delete', 'field_catalog_batch_save', 'field_catalog_favourite', 'field_catalog_note', 'field_catalog_price_save', 'field_estimate_annotations_save', 'field_estimate_area_delete', 'field_estimate_area_photos', 'field_estimate_area_quantities_from', 'field_estimate_area_save', 'field_estimate_assembly_drop', 'field_estimate_audit_correct', 'field_estimate_audit_save', 'field_estimate_batch_drop', 'field_estimate_create', 'field_estimate_delete', 'field_estimate_exterior_from_plans', 'field_estimate_facet_drop', 'field_estimate_gla_save', 'field_estimate_item_delete', 'field_estimate_item_from_catalog', 'field_estimate_item_replace_with', 'field_estimate_item_wall_height', 'field_estimate_items_save', 'field_estimate_layout', 'field_estimate_lines_bulk', 'field_estimate_lines_import', 'field_estimate_lines_import_csv', 'field_estimate_lines_replace', 'field_estimate_lock', 'field_estimate_mode_apply', 'field_estimate_mode_edit', 'field_estimate_payment', 'field_estimate_plan_add', 'field_estimate_plan_delete', 'field_estimate_plan_rename', 'field_estimate_quick_add', 'field_estimate_revision_create', 'field_estimate_roof_corner', 'field_estimate_roof_dormer', 'field_estimate_roof_from_measure', 'field_estimate_roof_hole', 'field_estimate_roof_properties', 'field_estimate_roof_transform', 'field_estimate_roof_unequal', 'field_estimate_roof_waste', 'field_estimate_shape_delete', 'field_estimate_shape_save', 'field_estimate_share', 'field_estimate_share_copy', 'field_estimate_share_revoke', 'field_estimate_sketch_delete', 'field_estimate_sketch_save', 'field_estimate_stair_save', 'field_estimate_subcoverage', 'field_estimate_totals_edit', 'field_estimate_update', 'field_estimate_use_labor', 'field_form_fill', 'field_form_save', 'field_job_create', 'field_job_file_items', 'field_job_files_zip', 'field_job_folder_save', 'field_job_move', 'field_measure_create', 'field_measure_finalize', 'field_measure_save', 'field_order_start', 'field_pricebook_seed', 'field_proposal_part_price', 'field_proposal_part_qty', 'field_proposal_parts', 'field_roof_parts_load', 'field_trade_delete', 'field_trade_save', 'field_trade_seed', 'pm_maintenance_request', 'social_failed_copy', 'social_hashtag_delete', 'social_hashtag_save', 'social_planner_approve', 'social_planner_compose', 'social_planner_edit', 'social_planner_queue_add', 'social_planner_reject', 'social_template_delete', 'social_template_save']);
  for (const n of WRITES) {
    for (const confirm of [undefined, false, 'true', 1]) {
      const r = toRestCall(n, { ...argsFor(n), confirm });
      assert.ok(r.local, `${n} confirm=${confirm} answers locally`);
      assert.equal(r.local.isError, true);
      assert.equal(JSON.parse(r.local.content[0].text).error, 'confirm_required');
      assert.equal(r.path, undefined, 'no REST call');
    }
    const ok = toRestCall(n, argsFor(n));
    assert.equal(ok.body.run, true, n);
    assert.equal(ok.body.confirm, true, n);
    assert.match(ok.body.action, /^[a-z-]+$/, n);
  }
  for (const n of ['books_journal_entry', 'books_mark_ar_paid', 'books_record_deposit']) assert.equal(R14_TOOLS[n][3].destructiveHint, true, `${n} moves money`);
  assert.equal(toRestCall('books_mark_ar_paid', { id: 4, unpaid: true, confirm: true }).body.action, 'mark-ar-unpaid');
  const je = toRestCall('books_journal_entry', { entry_date: '2026-10-01', lines: [{ account_id: 5, debit: '10.00' }, { account_id: 9, credit: '10.00', memo: 'x' }], confirm: true });
  assert.deepEqual(je.body.params, { entry_date: '2026-10-01', line_account_0: 5, line_debit_0: '10.00', line_account_1: 9, line_credit_1: '10.00', line_memo_1: 'x' });
  const mv = toRestCall('field_job_move', { job_id: 7, status: 'Sold', expected_status: 'Bid Sent', confirm: true });
  assert.deepEqual(mv.body, { run: true, confirm: true, action: 'move', params: { job: 7, job_id: 7, status: 'Sold', expected_status: 'Bid Sent' } });
});

test('JN-031: MCP job creation forwards estimated labor in minutes', () => {
  const tool = MCP_TOOLS.find(item => item.name === 'field_job_create');
  assert.equal(tool.inputSchema.properties.estimated_minutes?.minimum, 0);
  const call = toRestCall('field_job_create', { confirm: true, contact_id: 6, estimated_minutes: 0 });
  assert.deepEqual(call.body.params, { contact_id: 6, estimated_minutes: 0 });
});

test('r14 inputSchemas are valid JSON-schema objects', () => {
  for (const t of MCP_TOOLS.filter((x) => NAMES.includes(x.name))) {
    const s = t.inputSchema;
    assert.equal(s.type, 'object', t.name);
    assert.equal(typeof s.properties, 'object', t.name);
    assert.equal(s.additionalProperties, false, t.name);
    assert.ok(Array.isArray(s.required), t.name);
    for (const r of s.required) assert.ok(r in s.properties, `${t.name}: required ${r} is a property`);
    for (const [k, p] of Object.entries(s.properties)) assert.ok(p && typeof p === 'object' && (p.type || p.enum), `${t.name}.${k} has a type`);
    assert.ok('project' in s.properties && 'project_domain' in s.properties, `${t.name} takes project/project_domain`);
    if (!WRITES.includes(t.name)) assert.ok('max_rows' in s.properties, `${t.name} takes max_rows`);
    assert.ok(t.description.length > 20 && t.description.length < 900, `${t.name} description`);
    assert.doesNotThrow(() => JSON.stringify(s));
  }
});

test('list_tools states the registry count and every toolkit', () => {
  const lt = MCP_TOOLS.find((t) => t.name === 'list_tools');
  assert.match(lt.description, new RegExp(`\\(${allTools().length},`));
  for (const k of ['crm', 'field', 'books', 'concierge', 'seo', 'pm']) assert.match(lt.inputSchema.properties.toolkit.description, new RegExp(`\\b${k}\\b`));
});

test('stdio server: a write without confirm never reaches the REST caller', async () => {
  const calls = [];
  const server = buildStdioServer(async (rest) => { calls.push(rest); return { status: 200, body: { ok: true } }; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const refused = await client.callTool({ name: 'field_job_move', arguments: { job_id: 1, status: 'Sold', expected_status: '' } });
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 0);
  const read = await client.callTool({ name: 'books_report', arguments: { report: 'ar-aging' } });
  assert.equal(read.isError, false);
  assert.deepEqual(calls, [{ method: 'POST', path: '/api/v1/tools/books/ar-aging', body: { params: {} } }]);
  await client.close(); await server.close();
});

test('field_measure reads one measure; create/save/finalize press the measure page buttons (facet ids may be any string)', () => {
  const r = toRestCall('field_measure', { job: 289, measure: 38, project: 2 });
  assert.deepEqual(r, { method: 'POST', path: '/api/v1/tools/field/measure', body: { project: 2, params: { job: 289, measure: 38 } } });
  const c = toRestCall('field_measure_create', { job_id: 289, confirm: true });
  assert.equal(c.body.action, 'create');
  assert.deepEqual(c.body.params, { job: 289, job_id: 289, source: 'draw' });
  const facets = [{ id: 'r1', ring: [[-84.3, 37.7], [-84.3, 37.701], [-84.299, 37.701]], pitch: 3, pitch_source: 'drawn' }];
  const edges = [{ id: '-84.3000000,37.7000000|-84.3000000,37.7010000', type: 'eave' }];
  const sv = toRestCall('field_measure_save', { measure_id: 38, revision: 3, facets, edges, confirm: true });
  assert.equal(sv.body.action, 'save');
  assert.deepEqual(sv.body.params, { measure: 38, measure_id: 38, revision: 3, facets, edges });
  const f = toRestCall('field_measure_finalize', { measure_id: 38, revision: 4, confirm: true });
  assert.equal(f.body.action, 'finalize');
  assert.deepEqual(f.body.params, { measure: 38, measure_id: 38, revision: 4 });
});
