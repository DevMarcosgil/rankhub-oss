// G-04 (Dec 27, 2026): agent-directory listings — the packaging + metadata
// for the ChatGPT Apps, Claude Connectors and Microsoft Copilot directories,
// built from ONE canonical listing so the three submissions can never drift.
// Pure: no DB. A listing that fails its own validator is worse than none —
// every directory reviews the metadata before a human ever sees the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DIRECTORY_IDS, buildDirectoryPackage, validateDirectoryPackage, copilotAppIdPlaceholder,
} from '../src/agent-directory.js';
import { MCP_TOOLS } from '../src/api/mcp-tools.js';

const ORIGIN = 'https://verticalagent.app';
const pkg = buildDirectoryPackage(ORIGIN);

test('the package carries exactly the three target directories', () => {
  assert.deepEqual([...DIRECTORY_IDS].sort(), ['chatgpt', 'claude', 'copilot']);
  assert.deepEqual(Object.keys(pkg.listings).sort(), ['chatgpt', 'claude', 'copilot']);
  assert.equal(pkg.name, 'RankHub');
  assert.equal(pkg.mcp.endpoint, `${ORIGIN}/mcp`);
});

test('every listing carries the fields its directory reviews', () => {
  for (const id of DIRECTORY_IDS) {
    const l = pkg.listings[id];
    assert.ok(l.displayName, `${id}: display name`);
    assert.ok(l.shortDescription && l.shortDescription.length <= 80, `${id}: short description within directory limits`);
    assert.ok(l.longDescription && l.longDescription.length >= 100, `${id}: a real long description`);
    assert.ok(l.developerName, `${id}: developer name`);
    assert.ok(Array.isArray(l.categories) && l.categories.length >= 1, `${id}: at least one category`);
    assert.equal(l.privacyPolicyUrl, `${ORIGIN}/privacy`, `${id}: privacy policy on the live legal page`);
    assert.equal(l.termsOfServiceUrl, `${ORIGIN}/terms`, `${id}: terms on the live legal page`);
    assert.equal(l.supportUrl, `${ORIGIN}/support`, `${id}: support page`);
    assert.ok(l.iconUrl.startsWith(`${ORIGIN}/`), `${id}: icon served from the app origin`);
    assert.ok(Array.isArray(l.capabilities) && l.capabilities.length >= 3, `${id}: capability list`);
    assert.equal(l.submission.state, 'package-ready', `${id}: submission state is honest — package ready, not submitted`);
    assert.ok(l.submission.ownerStep && l.submission.ownerStep.length > 20, `${id}: the owner step is spelled out`);
  }
});

test('legal and icon URLs point at pages and files that exist', () => {
  // /privacy, /terms, /support are public routes (src/security.js PUBLIC set,
  // src/routes/ios-public.js); the icons are static files in public/.
  for (const rel of ['icon-512.png', 'icon-192.png']) {
    assert.ok(existsSync(fileURLToPath(new URL(`../public/${rel}`, import.meta.url))), `public/${rel} exists`);
  }
  assert.equal(pkg.listings.chatgpt.iconUrl, `${ORIGIN}/icon-512.png`);
});

test('the MCP server card is the discovery shape directories and clients read', () => {
  const card = pkg.serverCard;
  assert.equal(card.serverInfo.name, 'rankhub');
  assert.ok(card.serverInfo.version, 'server card carries a version');
  assert.equal(card.transport.endpoint, `${ORIGIN}/mcp`);
  assert.equal(card.transport.type, 'streamable-http');
  const schemes = card.authentication.schemes.map((s) => s.type);
  assert.ok(schemes.includes('oauth2'), 'oauth2 advertised (G-02 floor)');
  assert.ok(schemes.includes('apiKey'), 'api key advertised (the existing rh_ path)');
  assert.equal(card.authentication.protectedResourceMetadata, `${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(card.authentication.authorizationServerMetadata, `${ORIGIN}/.well-known/oauth-authorization-server`);
  assert.ok(card.capabilities.tools, 'tools capability declared');
});

test('the Copilot package is a real Teams-format manifest with the API plugin pointed at /mcp', () => {
  const m = pkg.copilotManifest;
  assert.ok(m.$schema.includes('microsoft'), 'Teams manifest schema');
  assert.ok(m.manifestVersion, 'manifest version');
  assert.equal(m.id, copilotAppIdPlaceholder, 'app id is the documented placeholder until Partner Center issues one');
  assert.match(m.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'app id is GUID-shaped');
  assert.equal(m.name.short, 'RankHub');
  assert.ok(m.description.full.length >= 100, 'full description');
  assert.equal(m.icons.color, 'color.png');
  assert.equal(m.icons.outline, 'outline.png');
  assert.equal(m.validDomains[0], 'verticalagent.app');
  const plugin = m.copilotAgents.declarativeAgents[0].actions[0];
  assert.equal(plugin.type, 'APIPlugin');
  assert.ok(plugin.url.endsWith('/copilot-plugin.json'), 'plugin manifest is served beside the package');
  const pd = pkg.copilotPlugin;
  assert.equal(pd.schema_version, 'v2');
  assert.equal(pd.namespace, 'rankhub');
  assert.equal(pd.functions[0].capabilities.response_semantics.data_path, '$');
  assert.equal(pd.runtimes[0].run_for_functions[0], pd.functions[0].name, 'the runtime runs the declared function');
  assert.ok(pd.runtimes[0].spec.url.endsWith('/api/v1/openapi.json'), 'the runtime points at the live OpenAPI document');
});

test('every externally visible MCP tool carries the annotations directories review', () => {
  // OpenAI Apps SDK and the Claude directory both review tool annotations:
  // a tool without readOnly/destructive hints fails review or gets the
  // strictest default. The named surface is small by design (G-13).
  assert.ok(MCP_TOOLS.length >= 3, 'the named MCP surface exists');
  for (const t of MCP_TOOLS) {
    assert.ok(t.name, 'tool has a name');
    assert.ok(t.description && t.description.length >= 20, `${t.name}: a reviewable description`);
    assert.ok(t.annotations, `${t.name}: annotations present`);
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean', `${t.name}: readOnlyHint is explicit`);
    assert.equal(typeof t.annotations.destructiveHint, 'boolean', `${t.name}: destructiveHint is explicit`);
    assert.equal(typeof t.annotations.openWorldHint, 'boolean', `${t.name}: openWorldHint is explicit`);
  }
});

test('the validator passes the shipped package and catches a broken one', () => {
  assert.deepEqual(validateDirectoryPackage(pkg, ORIGIN), [], 'shipped package is valid');
  const broken = JSON.parse(JSON.stringify(pkg));
  delete broken.listings.claude.privacyPolicyUrl;
  broken.listings.chatgpt.shortDescription = 'x'.repeat(200);
  broken.copilotManifest.id = 'not-a-guid';
  broken.serverCard.transport.endpoint = 'https://example.com/mcp';
  const problems = validateDirectoryPackage(broken, ORIGIN);
  assert.ok(problems.some((p) => p.includes('claude') && p.includes('privacy')), 'missing privacy URL caught');
  assert.ok(problems.some((p) => p.includes('chatgpt') && p.includes('short')), 'over-long short description caught');
  assert.ok(problems.some((p) => p.includes('copilot') && p.includes('GUID')), 'bad Copilot app id caught');
  assert.ok(problems.some((p) => p.includes('server card')), 'wrong MCP endpoint caught');
});

test('no listing claims a state the record does not support', () => {
  // Directory copy is a public claim: nothing here may say listed, approved
  // or live — the submissions are owner ops steps and have not happened.
  const text = JSON.stringify(pkg).toLowerCase();
  for (const banned of ['now listed', 'approved by openai', 'approved by anthropic', 'approved by microsoft', 'live in the directory']) {
    assert.ok(!text.includes(banned), `package never claims "${banned}"`);
  }
});
