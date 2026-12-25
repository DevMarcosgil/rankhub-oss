// r13-seo item 5 (Semrush #75 P2): content publishing. A saved document goes to WordPress as a DRAFT through the
// existing connector path (never status publish) after prePublishQA with ctx.project: the realty licence 900100 in a
// Acme Roofing document is refused before any request leaves; the same number on Acme Property Group passes.
// Plus .docx and HTML downloads for Google Docs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, addProject, member, guardFetch } = await import('./r13-seo.fixture.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { saasDeps } = await import('../src/routes/saas.js');
const { zipEntries } = await import('../src/util/zip.js');
const { docToHtml, docBlocks } = await import('../src/tools/content-export.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function doc(t, projectId, title, body, kind = 'draft') {
  const r = await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, ?, ?, ?, ?)', [t.workspaceId, projectId, kind, title, body, JSON.stringify({ meta_description: 'A short summary.' })]);
  return r.insertId;
}

test('pure: body text to blocks and HTML (headings, bullets, bold, links, escaping)', () => {
  const body = '# Roof repair in Richmond\n\nWe fix **leaks** fast. See [our page](https://acmeroofing.example/x).\n\n- Flat roofs\n- Shingles <b>\n\n## Next steps\nCall us.';
  assert.deepEqual(docBlocks(body).map((b) => b.type), ['h1', 'p', 'ul', 'h2', 'p']);
  const html = docToHtml(body);
  assert.match(html, /<h1>Roof repair in Richmond<\/h1>/);
  assert.match(html, /<strong>leaks<\/strong>/);
  assert.match(html, /<a href="https:\/\/acmeroofing.example\/x">our page<\/a>/);
  assert.match(html, /<li>Shingles &lt;b&gt;<\/li>/, 'raw HTML in the text is escaped');
});

test('WordPress draft: CRR 900100 blocked before any fetch; realty passes with status draft; dedupe; roles', async () => {
  const t = await tenant(app, 'wp@example.com');
  const mgr = await addProject(t, { domain: 'acmeproperty.example', name: 'Acme Property Group' });
  for (const pid of [t.projectId, mgr]) await saveProjectConnection(t.workspaceId, pid, 'wordpress', { url: `https://wp${pid}.example.com`, username: 'editor', password: 'application-password' });
  const crrDoc = await doc(t, t.projectId, 'Roof repair Richmond KY', '# Roof repair Richmond KY\n\nCentral Roof Repair fixes leaks. Ours is 900100.');
  const mgrDoc = await doc(t, mgr, 'Buying a home in Lexington', '# Buying a home in Lexington\n\nBy Workspace Owner, KY Real Estate License No. 900100.');

  const sent = [];
  const original = saasDeps.wordpressFetch;
  // Fix-it lane (2026-11-30): a send is a POST plus a read-back GET — the draft counts only when
  // WordPress serves it back with the same ID and status 'draft'. The stub answers both.
  saasDeps.wordpressFetch = async (url, opts) => { sent.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null }); return new Response(JSON.stringify({ id: 4321, status: 'draft' }), { status: (opts?.method || 'GET') === 'GET' ? 200 : 201, headers: { 'content-type': 'application/json' } }); };
  const g = guardFetch();
  try {
    // CRR: refused by the project-aware gate, nothing sent, nothing claimed.
    const blocked = await t.b.post(`/content/docs/${crrDoc}/wordpress-draft`, { confirm: 'yes' }, { accept: 'application/json' });
    assert.equal(blocked.statusCode, 422, blocked.body);
    const why = JSON.parse(blocked.body);
    assert.ok(why.failing.includes('PQ-03'), 'licence rule PQ-03 blocks');
    assert.match(JSON.stringify(why.blocks), /900100/);
    assert.equal(sent.length, 0, 'blocked before any WordPress request');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_wp_drafts')).n), 0);
    // Without the tick box nothing happens either.
    assert.equal((await t.b.post(`/content/docs/${mgrDoc}/wordpress-draft`, {})).statusCode, 400);
    assert.equal(sent.length, 0);
    // Realty: passes; the one outbound payload is a draft.
    const okRes = await t.b.post(`/content/docs/${mgrDoc}/wordpress-draft`, { confirm: 'yes' });
    assert.equal(okRes.statusCode, 302, okRes.body);
    assert.match(okRes.headers.location, /\/content\/my-content\?doc=\d+.*wp=WordPress%20draft%20%234321/);
    assert.equal(sent.length, 2, 'the POST plus its read-back GET');
    assert.equal(sent[0].body.status, 'draft', 'the outbound payload is a draft');
    assert.equal(sent[0].opts.redirect, 'manual', 'redirects are reported, never followed into a GET (Fix-it lane)');
    assert.match(sent[0].url, /^https:\/\/wp\d+\.example\.com\/wp-json\/wp\/v2\/posts$/);
    assert.equal(sent[0].url, `https://wp${mgr}.example.com/wp-json/wp/v2/posts`, 'the document\'s own project site');
    assert.match(sent[0].body.content, /<h1>Buying a home in Lexington<\/h1>/);
    assert.equal(sent[0].body.excerpt, 'A short summary.');
    assert.equal(sent[1].opts.method || 'GET', 'GET');
    assert.equal(sent[1].url, `https://wp${mgr}.example.com/wp-json/wp/v2/posts/4321?context=edit`, 'the read-back asks WordPress for the draft it just created');
    const claim = await one('SELECT state, external_id, project_id FROM content_wp_drafts');
    assert.deepEqual({ ...claim }, { state: 'complete', external_id: '4321', project_id: mgr });
    // The same text twice is refused (no duplicate drafts); an edit makes a new draft possible.
    assert.equal((await t.b.post(`/content/docs/${mgrDoc}/wordpress-draft`, { confirm: 'yes' })).statusCode, 409);
    assert.equal(sent.length, 2, 'the refusal happens before any WordPress request');
    // A WordPress answer that is not a draft is never reported as success.
    await q('UPDATE content_docs SET body = CONCAT(body, "\\n\\nUpdated.") WHERE id = ?', [mgrDoc]);
    saasDeps.wordpressFetch = async () => new Response(JSON.stringify({ id: 99, status: 'publish' }), { status: 201 });
    assert.equal((await t.b.post(`/content/docs/${mgrDoc}/wordpress-draft`, { confirm: 'yes' })).statusCode, 502);
    // Member: 403 (owner/admin only); another workspace: 404; an API key: 403.
    const m = await member(app, t, 'wp-member@example.com', 'member');
    assert.equal((await m.b.post(`/content/docs/${mgrDoc}/wordpress-draft`, { confirm: 'yes' })).statusCode, 403);
    const other = await tenant(app, 'wp-other@example.com');
    assert.equal((await other.b.post(`/content/docs/${mgrDoc}/wordpress-draft`, { confirm: 'yes' })).statusCode, 404);
    const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write', 'publish'] });
    const viaKey = await app.inject({ method: 'POST', url: `/content/docs/${mgrDoc}/wordpress-draft`, headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: JSON.stringify({ confirm: 'yes' }) });
    assert.ok([401, 403].includes(viaKey.statusCode), `an API key is refused on the app route (${viaKey.statusCode})`);
    // Through the API's action re-entry the key user reaches the handler, which refuses API keys outright.
    const viaAction = await app.inject({ method: 'POST', url: `/api/v1/actions/content/docs/${mgrDoc}/wordpress-draft`, headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: JSON.stringify({ confirm: 'yes' }) });
    assert.ok(viaAction.statusCode >= 400, `the action re-entry is refused too (${viaAction.statusCode})`);
    assert.equal(sent.length, 2, 'no draft from an API key (the count is the verified send: POST + read-back GET)');
    assert.deepEqual(g.calls, [], 'no other outside call');
  } finally { saasDeps.wordpressFetch = original; g.restore(); }

  // The editor shows the Publish box to the owner (and why not, to a member).
  const page = await t.b.get(`/content/my-content?doc=${mgrDoc}&project=${mgr}`);
  assert.match(page.body, /Send as WordPress draft/);
  assert.match(page.body, /export\.docx/);
  const m2 = await member(app, t, 'wp-member2@example.com', 'member');
  const mp = await m2.b.get(`/content/my-content?doc=${mgrDoc}`);
  assert.doesNotMatch(mp.body, /Send as WordPress draft/);
  assert.match(mp.body, /owner or admin can send this as a WordPress draft/);
});

test('.docx and HTML exports of a document (workspace scoped)', async () => {
  const t = await tenant(app, 'wp-export@example.com');
  const id = await doc(t, t.projectId, 'Flat roof guide', '# Flat roof guide\n\n## Signs of a leak\n\n- Ponding water\n- **Blisters**');
  const docx = await t.b.request({ url: `/content/docs/${id}/export.docx` });
  assert.equal(docx.statusCode, 200);
  assert.match(docx.headers['content-type'], /wordprocessingml\.document/);
  assert.match(docx.headers['content-disposition'], /attachment; filename="flat-roof-guide-\d+\.docx"/);
  const entries = zipEntries(docx.rawPayload);
  const names = entries.map((e) => e.name);
  for (const n of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml']) assert.ok(names.includes(n), `docx has ${n}`);
  const xml = entries.find((e) => e.name === 'word/document.xml').data.toString('utf8');
  assert.match(xml, /<w:pStyle w:val="Heading2"\/><\/w:pPr><w:r><w:t xml:space="preserve">Signs of a leak/);
  assert.match(xml, /<w:b\/><\/w:rPr><w:t xml:space="preserve">Blisters/);
  const html = await t.b.get(`/content/docs/${id}/export.html`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /<h2>Signs of a leak<\/h2>/);
  assert.match(html.body, /<meta name="description" content="A short summary.">/);
  const other = await tenant(app, 'wp-export-other@example.com');
  assert.equal((await other.b.get(`/content/docs/${id}/export.docx`)).statusCode, 404);
  assert.equal((await t.b.get(`/content/docs/${id}/export.exe`)).statusCode, 404);
});
