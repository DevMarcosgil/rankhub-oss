// test/oauth.mcp-g02.test.js - G-02: OAuth 2.1 remote MCP (MCP spec 2025-11-25 authorization floor).
// Builds on the migration-306 OAuth provider (src/oauth/provider.js): Protected Resource Metadata
// (RFC 9728), OIDC discovery, Dynamic Client Registration (RFC 7591), PKCE S256 (already mandatory),
// OAuth tokens accepted on /mcp with RFC 8707 audience binding + scope step-up, per-client consent
// naming the MCP connection, and a full audit row for every OAuth MCP tool call (migration 946).
// Existing rh_ API keys keep working on /mcp unchanged. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { pkceChallenge } = await import('../src/oauth/provider.js');
const { createKey, resetRateLimits } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const BASE = 'http://localhost:3000'; // helpers.js pins APP_URL to this
const MCP_RESOURCE = `${BASE}/mcp`;
const API_RESOURCE = `${BASE}/api/v1`;
const REDIRECT = 'https://app.vendor.example/callback';
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const verifierOf = () => crypto.randomBytes(48).toString('base64url');
const mcp = (token, method, params = {}, id = 1) => app.inject({ method: 'POST', url: '/mcp', headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id, method, params } });
const tokenCall = (body, headers = {}) => app.inject({ method: 'POST', url: '/oauth/token', payload: body, headers });

async function register(dev, extra = {}) {
  const res = await dev.post('/settings/developer/apps', { name: 'Vendor App', description: 'Syncs jobs', redirect_uris: REDIRECT, scopes: ['read', 'write'], visibility: 'private', ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}
async function authorize(who, client, { scope = 'read write', state = 'st-1', redirect = REDIRECT, decision = 'allow', verifier = verifierOf(), resource } = {}) {
  const params = { response_type: 'code', client_id: client.client_id, redirect_uri: redirect, scope, state, code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256', ...(resource ? { resource } : {}) };
  const page = await who.b.get(`/oauth/authorize?${new URLSearchParams(params)}`);
  if (page.statusCode !== 200) { const loc = page.headers.location ? new URL(page.headers.location, 'https://rankhub.test') : null; return { res: page, page, params, verifier, location: loc, code: loc?.searchParams.get('code') || null }; }
  const res = await who.b.post('/oauth/authorize', { ...params, decision });
  const loc = res.headers.location ? new URL(res.headers.location) : null;
  return { res, page, params, verifier, location: loc, code: loc?.searchParams.get('code') || null };
}
async function connect(dev, who, opts = {}) {
  const client = opts.client || await register(dev, opts.app);
  const a = await authorize(who, client, opts.auth);
  assert.ok(a.code, `no code: ${a.res.statusCode} ${a.res.headers.location || a.res.body.slice(0, 200)}`);
  const t = await tokenCall({ grant_type: 'authorization_code', code: a.code, redirect_uri: a.params.redirect_uri, code_verifier: a.verifier, client_id: client.client_id, client_secret: client.client_secret, ...(opts.auth?.resource ? { resource: opts.auth.resource } : {}) });
  assert.equal(t.statusCode, 200, t.body);
  return { client, tokens: t.json(), a };
}

test('discovery: protected-resource metadata, OIDC discovery, extended AS metadata', async () => {
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const r = await app.inject({ method: 'GET', url: path });
    assert.equal(r.statusCode, 200, path);
    const j = r.json();
    assert.equal(j.resource, MCP_RESOURCE);
    assert.deepEqual(j.authorization_servers, [BASE]);
    assert.ok(j.scopes_supported.includes('read') && j.scopes_supported.includes('write'));
    assert.deepEqual(j.bearer_methods_supported, ['header']);
  }
  const oidc = await app.inject({ method: 'GET', url: '/.well-known/openid-configuration' });
  assert.equal(oidc.statusCode, 200);
  assert.equal(oidc.json().issuer, BASE);
  assert.equal(oidc.json().authorization_endpoint, `${BASE}/oauth/authorize`);
  assert.deepEqual(oidc.json().code_challenge_methods_supported, ['S256']);
  const as = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
  assert.equal(as.json().registration_endpoint, `${BASE}/oauth/register`);
  assert.equal(as.json().authorization_response_iss_parameter_supported, true);
});

test('unauthenticated /mcp answers 401 with a resource_metadata challenge (RFC 9728 §5.1)', async () => {
  const r = await app.inject({ method: 'POST', url: '/mcp', headers: MCP_HEADERS, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  assert.equal(r.statusCode, 401);
  assert.match(r.headers['www-authenticate'] || '', /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test('dynamic client registration: public (none) and confidential clients, bad redirects refused, never listed in the marketplace', async () => {
  const pub = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude Desktop', redirect_uris: ['http://localhost:8080/cb'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'read' } });
  assert.equal(pub.statusCode, 201, pub.body);
  assert.match(pub.json().client_id, /^rhapp_[A-Za-z0-9_-]{24}$/);
  assert.equal(pub.json().client_secret, undefined, 'a public client gets no secret');
  assert.equal(pub.json().token_endpoint_auth_method, 'none');
  const conf = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Vendor MCP', redirect_uris: ['https://vendor.example/cb'], token_endpoint_auth_method: 'client_secret_post', scope: 'read write' } });
  assert.equal(conf.statusCode, 201, conf.body);
  assert.match(conf.json().client_secret, /^rhsec_[A-Za-z0-9_-]{43}$/);
  for (const bad of [{ redirect_uris: ['https://v.example/cb#frag'] }, { redirect_uris: ['http://evil.example/cb'] }, { redirect_uris: [] }, { scope: 'read admin' }, { grant_types: ['password'] }, { token_endpoint_auth_method: 'private_key_jwt' }]) {
    const r = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Bad', redirect_uris: ['https://v.example/cb'], ...bad } });
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
    assert.ok(r.json().error, JSON.stringify(bad));
  }
  // A dynamically registered client is a connection client, not a marketplace listing.
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const listing = (await dev.get('/marketplace')).json().apps;
  assert.ok(!listing.some((x) => x.name === 'Claude Desktop' || x.name === 'Vendor MCP'));
});

test('a dynamically registered public client completes the MCP flow with PKCE and no secret', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'MCP Client', redirect_uris: ['http://localhost:8080/cb'], token_endpoint_auth_method: 'none', scope: 'read' } });
  const client = reg.json();
  const a = await authorize(dev, { client_id: client.client_id }, { scope: 'read', redirect: 'http://localhost:8080/cb', resource: MCP_RESOURCE });
  assert.ok(a.code, `no code: ${a.res.headers.location || a.res.body.slice(0, 200)}`);
  assert.match(a.page.body, /AI assistant|MCP/, 'the consent screen names the MCP connection when resource=/mcp');
  const t = await tokenCall({ grant_type: 'authorization_code', code: a.code, redirect_uri: 'http://localhost:8080/cb', code_verifier: a.verifier, client_id: client.client_id, resource: MCP_RESOURCE });
  assert.equal(t.statusCode, 200, t.body);
  const list = await mcp(t.json().access_token, 'tools/list');
  assert.equal(list.statusCode, 200, list.body);
  assert.ok(list.json().result.tools.length > 0);
});

test('OAuth tokens work on /mcp: tools/list, a read call, and the audit log records every call', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const { tokens } = await connect(dev, dev, { auth: { resource: MCP_RESOURCE } });
  const list = await mcp(tokens.access_token, 'tools/list');
  assert.equal(list.statusCode, 200, list.body);
  assert.ok(list.json().result.tools.some((t) => t.name === 'list_projects'));
  const call = await mcp(tokens.access_token, 'tools/call', { name: 'list_projects', arguments: {} }, 2);
  assert.equal(call.statusCode, 200, call.body);
  assert.match(JSON.stringify(call.json()), /dev@example\.com|projects/i);
  const rows = await q('SELECT tool_name, is_write, app_id, token_id, workspace_id FROM mcp_oauth_audit_log WHERE workspace_id = ? ORDER BY id', [dev.workspaceId]);
  assert.ok(rows.some((r) => r.tool_name === 'list_projects' && Number(r.is_write) === 0), JSON.stringify(rows));
  assert.ok(rows.every((r) => Number(r.app_id) > 0 && Number(r.token_id) > 0));
  // Audience binding cuts both ways: this MCP-bound token is NOT a REST token.
  const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(me.statusCode, 401);
});

test('audience binding: a token minted for the REST resource is refused on /mcp, and an unknown resource is refused at authorize', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const client = await register(dev);
  const bad = await authorize(dev, client, { resource: 'https://evil.example/mcp' });
  assert.equal(bad.code, null);
  assert.equal(bad.location.searchParams.get('error'), 'invalid_target');
  const { tokens } = await connect(dev, dev, { client, auth: { resource: API_RESOURCE } });
  const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(me.statusCode, 200, 'an api-bound token works on the API');
  const list = await mcp(tokens.access_token, 'tools/list');
  assert.equal(list.statusCode, 401, 'an api-bound token does not work on /mcp');
});

test('step-up: a read-only OAuth token calling a write tool gets insufficient_scope naming the missing scope, and the attempt is audited', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const { tokens } = await connect(dev, dev, { auth: { scope: 'read', resource: MCP_RESOURCE } });
  const r = await mcp(tokens.access_token, 'tools/call', { name: 'field_job_create', arguments: { customer_name: 'Nope', confirm: true } }, 3);
  assert.equal(r.statusCode, 200, r.body);
  const text = JSON.stringify(r.json());
  assert.match(text, /insufficient_scope/);
  assert.match(text, /write/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 0, 'nothing was written');
  const row = await one("SELECT is_write, required_scope, status FROM mcp_oauth_audit_log WHERE tool_name = 'field_job_create'");
  assert.ok(row && Number(row.is_write) === 1 && row.required_scope === 'write', JSON.stringify(row));
});

test('legacy rh_ API keys keep working on /mcp exactly as before (no breaking change)', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const key = await createKey({ workspaceId: dev.workspaceId, userId: dev.userId, scopes: ['read'] });
  const list = await mcp(key.raw, 'tools/list');
  assert.equal(list.statusCode, 200, list.body);
  assert.ok(list.json().result.tools.length > 0);
  // An unbound (no resource requested) OAuth grant keeps its pre-G-02 reach: /mcp AND /api/v1.
  const { tokens } = await connect(dev, dev);
  const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.equal(me.statusCode, 200);
  assert.equal((await mcp(tokens.access_token, 'tools/list')).statusCode, 200);
  // And an OAuth token is still refused where it was always refused.
  const settings = await app.inject({ method: 'GET', url: '/settings/api-keys', headers: { authorization: `Bearer ${tokens.access_token}` } });
  assert.ok([401, 403].includes(settings.statusCode));
});
