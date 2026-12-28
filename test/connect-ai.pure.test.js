// G-24 (Dec 27, 2026): per-agent key templates + the public "Connect your AI"
// page's copy-paste client configs. Pure: no DB. The templates must resolve
// through the same preset path the key screens already use (presetScopes),
// and every config the page prints must be real, parseable, and pointed at
// the live MCP/REST surfaces — a placeholder config that does not parse is
// worse than none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { presetScopes, keyTemplate, keyTemplates } from '../src/api/keys.js';
import { mcpServerConfig, clineConfig, pasteBrief, KEY_PLACEHOLDER } from '../src/connect-ai.js';

const ORIGIN = 'https://verticalagent.app';

test('key templates: analyst + operator presets exist with valid capability scopes', () => {
  const templates = keyTemplates();
  const ids = templates.map((t) => t.id);
  assert.ok(ids.includes('analyst'), 'analyst template exists');
  assert.ok(ids.includes('operator'), 'operator template exists');
  assert.equal(new Set(ids).size, ids.length, 'template ids are unique');
  for (const t of templates) {
    assert.ok(t.keyName && t.keyName.length <= 191, `${t.id} carries a default key name`);
    assert.ok(t.label && t.label.length <= 120, `${t.id} carries a default agent label`);
    assert.ok(t.blurb, `${t.id} carries a one-line description for the key screens`);
    assert.ok(t.scopes.length >= 1, `${t.id} has at least one scope`);
    for (const s of t.scopes) assert.ok(['read', 'run', 'write', 'publish'].includes(s), `${t.id} scope ${s} is a real capability scope`);
    assert.ok(!t.scopes.includes('publish'), `${t.id} never hands out publish — sends stay on the owner's own key`);
  }
});

test('key templates: analyst is read-only, operator reads and runs but never writes', () => {
  assert.deepEqual(keyTemplate('analyst').scopes, ['read']);
  assert.deepEqual(keyTemplate('operator').scopes, ['read', 'run']);
});

test('key templates resolve through presetScopes, the path the key screens use', () => {
  for (const t of keyTemplates()) assert.deepEqual(presetScopes(t.id), t.scopes, `preset ${t.id}`);
  // The Wave 4 preset name keeps working and is the analyst template.
  assert.deepEqual(presetScopes('read-only-ai'), ['read']);
  assert.equal(keyTemplate('read-only-ai').id, 'analyst');
  assert.equal(presetScopes('no-such-template'), null);
  assert.equal(keyTemplate('no-such-template'), null);
  assert.equal(keyTemplate(''), null);
});

test('generic MCP config parses and points at /mcp with a Bearer key header', () => {
  const cfg = JSON.parse(mcpServerConfig(ORIGIN));
  const server = cfg.mcpServers.rankhub;
  assert.equal(server.url, `${ORIGIN}/mcp`);
  assert.equal(server.headers.Authorization, `Bearer ${KEY_PLACEHOLDER}`);
});

test('Cline config parses, is enabled, and carries the same endpoint + header', () => {
  const cfg = JSON.parse(clineConfig(ORIGIN));
  const server = cfg.mcpServers.rankhub;
  assert.equal(server.url, `${ORIGIN}/mcp`);
  assert.equal(server.headers.Authorization, `Bearer ${KEY_PLACEHOLDER}`);
  assert.equal(server.disabled, false);
});

test('paste-the-brief fallback names only real REST endpoints and the key header', () => {
  const brief = pasteBrief(ORIGIN);
  assert.ok(brief.includes(`${ORIGIN}/api/v1`), 'brief carries the REST base');
  assert.ok(brief.includes(`Authorization: Bearer ${KEY_PLACEHOLDER}`), 'brief carries the auth header');
  assert.ok(brief.includes('/api/v1/me'), 'brief starts with the identity check');
  assert.ok(brief.includes('/api/v1/projects'), 'brief lists projects');
  assert.ok(brief.includes('/api/v1/catalog'), 'brief points at the tool catalog');
  assert.ok(!/rh_[A-Za-z0-9_-]{16,}/.test(brief), 'brief never prints a real-looking key');
  assert.ok(!/rh_[A-Za-z0-9_-]{16,}/.test(mcpServerConfig(ORIGIN)), 'configs never print a real-looking key');
});
