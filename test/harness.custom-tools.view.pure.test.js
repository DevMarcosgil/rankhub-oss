import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import ejs from 'ejs';
import {load} from 'cheerio';
import {config} from '../src/config.js';
import {translator} from '../src/i18n.js';

const filename = fileURLToPath(new URL('../views/ros/page-harness-custom-tools.ejs', import.meta.url));
const source = readFileSync(filename, 'utf8');
function render(lang, values = {}) {
  const enabled = config.i18nEs;
  config.i18nEs = true;
  try {
    return load(ejs.render(source, {
      lang, tr: translator(lang), tools: [], queue: [], secretRefs: [], grants: [],
      editTool: null, projectId: 41, error: null, notice: null, ...values,
    }, {filename}));
  } finally { config.i18nEs = enabled; }
}

for (const [lang, heading, empty, save] of [
  ['en', 'Custom tools', 'No custom tools yet.', 'Save draft'],
  ['es', 'Herramientas personalizadas', 'Todavía no hay herramientas personalizadas.', 'Guardar el borrador'],
]) {
  test(`custom-tools page renders in ${lang} without an unavailable sidebar and preserves new-tool form values`, () => {
    const $ = render(lang);
    assert.equal($('html').attr('lang'), lang);
    assert.equal($('h1').text(), heading);
    assert.ok($('main').text().includes(empty));
    assert.equal($('input[name="action"][value="define_tool"]').closest('form').find('button').text(), save);
    assert.equal($('[name="input_schema_json"]').val(), '{"type":"object","properties":{}}');
    assert.equal($('[name="slug"]').attr('placeholder'), 'lead-pinger');
    assert.deepEqual($('[name="declared_class"] option').map((i, el) => $(el).val()).get(), ['action', 'read']);
    assert.deepEqual($('input[name="action"]').map((i, el) => $(el).val()).get(), ['define_tool', 'set_secret', 'grant', 'kill_all']);
    assert.ok($('form').toArray().every(el => $(el).attr('action') === '?project=41'));
  });
}

test('translated custom-tool page escapes user content and preserves stored definitions and approval actions', () => {
  const title = 'Tools <script>alert("title")</script>';
  const description = 'Save draft <img src=x onerror=alert(1)>';
  const endpoint = {url: 'https://hooks.example.com/receive?name=<value>', method: 'POST'};
  const schema = {type: 'object', properties: {note: {type: 'string'}}, required: ['note']};
  const flags = {moves_money: false, external_audience: false, reversible: true};
  const version = {version_num: 2, tier: 1, status: 'draft', content_hash: '0123456789abcdefZZ', endpoint, input_schema: schema, flags, timeout_ms: 1234};
  const tool = {id: 7, slug: 'lead-pinger', title, description, status: 'active', active_version: version, versions: [version], month_calls: 3, month_errors: 2, health_status: 'healthy', last_error: '<img src=x onerror=alert(2)>', last_called_at: '2026-12-17'};
  const $ = render('es', {
    tools: [tool, {...tool, id: 8, status: 'paused', active_version: null}], editTool: tool,
    queue: [{id: 13, entity_ref: 'custom/lead-pinger', tier: 3, status: 'pending', facts: ['<script>alert("fact")</script>'], created_at: '2026-12-17', expires_at: '2026-12-18', reason: 'Custom tools'}],
    secretRefs: ['Tools', '<script>secret-reference</script>'], grants: [{user_id: 29}], error: '<script>alert("error")</script>',
  });
  assert.equal($('script,img').length, 0, 'user content remains escaped HTML text');
  assert.equal($('[name="title"]').val(), title);
  assert.equal($('[name="description"]').val(), description);
  assert.equal($('li strong').first().text(), title, 'user names are never translated');
  assert.equal($('[name="endpoint_json"]').val(), JSON.stringify(endpoint));
  assert.equal($('[name="input_schema_json"]').val(), JSON.stringify(schema));
  assert.equal($('[name="flags_json"]').val(), JSON.stringify(flags));
  assert.equal($('[name="timeout_ms"]').val(), '1234');
  assert.ok($('main').text().includes('activa v2 (Nivel 1)'));
  assert.ok($('main').text().includes('usuario 29'));
  assert.ok($('main').text().includes('Tools, <script>secret-reference</script>'), 'secret reference names remain literal');
  assert.deepEqual($('input[name="action"]').map((i, el) => $(el).val()).get(), ['pause', 'request_activation', 'kill', 'resume', 'request_activation', 'kill', 'update_tool', 'approve', 'reject', 'set_secret', 'grant', 'kill_all']);
  assert.deepEqual($('input[name="approval_id"]').map((i, el) => $(el).val()).get(), ['13', '13']);
});

for (const [lang, label, summary] of [
  ['en', 'Code — JavaScript runs in the RankHub sandbox (needs HARNESS_CUSTOM_CODE)', 'code (node, {length} chars)'],
  ['es', 'Código: JavaScript se ejecuta en el entorno aislado de RankHub (requiere HARNESS_CUSTOM_CODE)', 'código (node, {length} caracteres)'],
]) {
  test(`custom-code editor preserves the stored code and machine values in ${lang}`, () => {
    const code = 'return "</textarea><script>alert(1)</script>";';
    const version = {version_num: 3, tier: 2, status: 'draft', content_hash: 'abcdef0123456789', kind: 'code', code: {runtime: 'node', source: code, secret_refs: ['API_TOKEN', 'Save draft']}};
    const $ = render(lang, {editTool: {id: 7, title: 'Code tool', description: 'Custom tools', versions: [version]}});
    assert.equal($('script').length, 0, 'stored code is escaped rather than executed');
    assert.equal($('[name="kind"]').val(), 'code');
    assert.deepEqual($('[name="kind"] option').map((i, el) => $(el).val()).get(), ['endpoint', 'code']);
    assert.equal($('[name="kind"] option[value="code"]').text(), label);
    assert.equal($('[name="code_source"]').val(), code);
    assert.equal($('[name="code_secret_refs"]').val(), 'API_TOKEN, Save draft');
    assert.equal($('[name="endpoint_json"]').val(), '');
    assert.ok($('main').text().includes(summary.replace('{length}', String(code.length))));
    assert.equal($('[name="action"][value="update_tool"]').length, 1);
  });
}
