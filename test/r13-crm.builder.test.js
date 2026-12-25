// test/r13-crm.builder.test.js — r13 CRM track (2026-10-06), BQ-19 / GHL #44: the campaign email builder.
// Sanitizer: XSS payloads go in, none survive; ordinary email HTML stays. Blocks: validated on save (no javascript: or
// data: links), edited one step at a time, previewed for desktop and phone in a sandboxed iframe, merge fields checked.
// Sending stays OFF: building, saving, previewing and snapshotting a campaign makes zero transport calls and queues no
// send job while Outbound email is off. Names and addresses are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const builder = await import('../src/crm/email-builder.js');
const out = await import('../src/crm/email-out.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { out.setTransport(null); await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/campaigns?format=json&project=${projectId}${extra}`;
  return {
    b, userId,
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${n}@example.com`, password: 'longenough123', workspaceName: `WS build ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `crm-build-${n}.example`]);
  return { workspaceId, projectId: p.insertId, owner: client(userId, workspaceId, p.insertId) };
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${t.workspaceId}-${++n}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
  return client(r.insertId, t.workspaceId, t.projectId);
}
async function consentingContact(t, name, email) {
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, name, email]);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'granted',0,'test fixture')", [c.insertId, t.workspaceId, t.projectId, email]);
  return c.insertId;
}

const XSS = [
  '<script>alert(1)</script>', '<SCRIPT SRC=//evil.example/x.js></SCRIPT>', '<img src=x onerror=alert(1)>', '<img src="https://ok.example/a.png" onload="alert(1)">',
  '<a href="javascript:alert(1)">x</a>', '<a href="jav&#x09;ascript:alert(1)">x</a>', '<a href="&#106;avascript:alert(1)">x</a>', '<a href="java&#0000115;cript:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>', '<a href="JaVaScRiPt&colon;alert(1)">x</a>', '<a href="vbscript:msgbox(1)">x</a>', '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
  '<svg onload=alert(1)><circle/></svg>', '<math><mtext><img src=x onerror=alert(1)></mtext></math>', '<iframe src="https://evil.example"></iframe>', '<object data="evil.swf"></object>', '<embed src="evil.swf">',
  '<div style="background:url(javascript:alert(1))">x</div>', '<div style="width:expression(alert(1))">x</div>', '<p style="behavior:url(x.htc)">x</p>',
  '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">', '<base href="https://evil.example/">', '<link rel="stylesheet" href="https://evil.example/x.css">', '<style>@import "https://evil.example/x.css";</style>',
  '<form action="javascript:alert(1)"><button>go</button></form>', '<body onload=alert(1)>', '"><script>alert(1)</script>', '<scr<script>ipt>alert(1)</script>', '<!--<script>alert(1)</script>-->',
  '<a href="https://ok.example" onclick="alert(1)" onmouseover=alert(1)>ok</a>', '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">', '<details open ontoggle=alert(1)>', '<video><source onerror="alert(1)"></video>',
  '</td></tr></table><script>alert(1)</script>', '<a href="&#x6A;&#x61;&#x76;&#x61;&#x73;&#x63;&#x72;&#x69;&#x70;&#x74;:alert(1)">x</a>', '<img src=`javascript:alert(1)`>', '<textarea><script>alert(1)</script></textarea>',
];
// A whole rendered email legitimately has <meta> and <body>; everything else on this list must never appear in it.
const BAD_DOC = /<script|<iframe|<svg|<math|<object|<embed|<base|<link|<style|<form|<video|<source|<details|\son[a-z]+\s*=|javascript:|vbscript:|data:|expression\(|behaviou?r\s*:|@import/i;
const BAD = /<script|<iframe|<svg|<math|<object|<embed|<meta|<base|<link|<style|<form|<body|<video|<source|<details|\son[a-z]+\s*=|javascript:|vbscript:|data:|expression\(|behaviou?r\s*:|@import/i;

test('sanitizer: every XSS payload is neutralised; ordinary email HTML survives', () => {
  for (const p of XSS) {
    const s = builder.sanitizeHtml(p);
    assert.ok(!BAD.test(s), `payload survived: ${p} -> ${s}`);
  }
  const all = builder.sanitizeHtml(XSS.join('\n'));
  assert.ok(!BAD.test(all), 'all payloads at once');
  // Closing tags only close what the sanitizer opened: a stray </table> cannot break out of the layout.
  assert.equal(builder.sanitizeHtml('</td></tr></table>hi'), 'hi');
  const good = '<p style="color: #333333; text-align: center">Hi <strong>there</strong>, <a href="https://example.com/x?a=1&amp;b=2" target="_blank">read more</a></p><ul><li>One</li></ul><img src="https://example.com/a.png" alt="A" width="200">';
  const s = builder.sanitizeHtml(good);
  assert.match(s, /<p style="color: #333333; text-align: center">Hi <strong>there<\/strong>/);
  assert.match(s, /<a href="https:\/\/example\.com\/x\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">read more<\/a>/);
  assert.match(s, /<img src="https:\/\/example\.com\/a\.png" alt="A" width="200">/);
  assert.match(builder.sanitizeHtml('<p>Hi {{contact.first_name}}</p>'), /\{\{contact\.first_name\}\}/, 'merge fields stay');
});

test('r13 review: a merge token cannot straddle an attribute and smuggle an event handler into an html block', async () => {
  const raw = '<span title="{{">}}" onmouseover="alert(1)" x="</span><p>tail {{contact.name}}</p>';
  const blocks = builder.parseBlocks([{ type: 'html', html: raw }]);
  for (const merge of [async (t) => t, async (t) => t.replace(/\{\{[^{}]*\}\}/g, '')]) {
    const { html } = await builder.renderEmail(blocks, { merge });
    const body = html.slice(html.indexOf('<body'));
    assert.ok(!/<[a-z][^>]*\sonmouseover\s*=/i.test(body), `no tag carries onmouseover: ${body.slice(0, 400)}`);
  }
  // A real merge field in an html block is still filled, escaped.
  const { html } = await builder.renderEmail(builder.parseBlocks([{ type: 'html', html: '<p>Hi {{contact.name}}</p>' }]), { merge: async (t) => t.replace('{{contact.name}}', 'Ann <b>') });
  assert.ok(html.includes('Hi Ann &lt;b&gt;'), 'known token filled and escaped');
});

test('blocks: validated on save; button and image addresses must be http(s) (links may be mailto:/tel:)', () => {
  assert.throws(() => builder.parseBlocks([{ type: 'button', label: 'Go', url: 'javascript:alert(1)' }]), /button needs/);
  assert.throws(() => builder.parseBlocks([{ type: 'image', src: 'data:image/png;base64,AAAA' }]), /image needs/);
  assert.throws(() => builder.parseBlocks([{ type: 'nope' }]), /unknown block type/);
  assert.throws(() => builder.parseBlocks('{bad json'), /valid JSON/);
  const ok = builder.parseBlocks([{ type: 'button', label: 'Call', url: 'tel:+18595550100' }, { type: 'html', html: '<b>x</b><script>y</script>' }]);
  assert.equal(ok[0].url, 'tel:+18595550100');
  assert.equal(ok[1].html, '<b>x</b>');
});

test('builder flow: create, add/edit/move/remove blocks, desktop + phone preview, merge-field check; member 403', async () => {
  const t = await tenant();
  await consentingContact(t, 'Pat Moore', 'pat@example.com');
  const k = await t.owner.must({ action: 'save-campaign', name: 'October newsletter', subject: 'Hi {{contact.first_name}}', channel: 'email' });
  assert.ok(k.id);
  let r = await t.owner.read(`&edit=${k.id}`);
  assert.equal(r.extra.editor.blocks.length, 2, 'starter heading + text');
  await t.owner.must({ action: 'add-block', campaign_id: k.id, block_type: 'html', html: XSS.join('') + '<p>Clean <a href="https://example.com/offer">offer</a></p>' });
  await t.owner.must({ action: 'add-block', campaign_id: k.id, block_type: 'button', label: 'Book now', url: 'https://example.com/book' });
  await t.owner.must({ action: 'add-block', campaign_id: k.id, block_type: 'text', text: 'Bye {{contact.nope}} and {{custom.missing_value}}' });
  const stored = await one('SELECT blocks, body FROM crm_campaigns WHERE id=?', [k.id]);
  assert.ok(!BAD.test(stored.blocks), 'the stored HTML block is already clean');
  assert.match(stored.body, /Book now: https:\/\/example\.com\/book/, 'plain-text body follows the blocks');
  r = await t.owner.read(`&edit=${k.id}`);
  const ed = r.extra.editor;
  assert.equal(ed.blocks.length, 5);
  assert.ok(!BAD_DOC.test(ed.html), `preview HTML is clean: ${(ed.html.match(BAD_DOC) || [])[0]}`);
  assert.match(ed.html, /Hi Pat/, 'preview fills merge fields for the first eligible contact');
  assert.match(ed.html, /href="https:\/\/example\.com\/book"/, 'preview links are the real addresses');
  assert.deepEqual(ed.check.unknown.sort(), ['contact.nope', 'custom.missing_value']);
  assert.equal(ed.check.ok, false);
  // Move the button up, update it, remove the bad text block.
  await t.owner.must({ action: 'move-block', campaign_id: k.id, index: 3, dir: 'up' });
  assert.equal((await t.owner.read(`&edit=${k.id}`)).extra.editor.blocks[2].type, 'button');
  await t.owner.must({ action: 'update-block', campaign_id: k.id, index: 2, label: 'Book a free inspection', url: 'https://example.com/book2', align: 'left' });
  await t.owner.must({ action: 'remove-block', campaign_id: k.id, index: 4 });
  r = await t.owner.read(`&edit=${k.id}`);
  assert.equal(r.extra.editor.blocks[2].label, 'Book a free inspection');
  assert.equal(r.extra.editor.check.ok, true);
  const bad = await t.owner.act({ action: 'update-block', campaign_id: k.id, index: 2, label: 'x', url: 'javascript:alert(1)' });
  assert.equal(bad.statusCode, 400);
  // HTML page: two sandboxed preview frames, the editor forms, no raw script anywhere in the srcdoc.
  const page = await t.owner.b.get(`/crm/campaigns?project=${t.projectId}&edit=${k.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-email-editor="campaign"/);
  assert.match(page.body, /<iframe sandbox="" referrerpolicy="no-referrer" title="Desktop preview" srcdoc="/);
  assert.match(page.body, /title="Phone preview"/);
  const srcdocs = [...page.body.matchAll(/srcdoc="([^"]*)"/g)].map(m => m[1]);
  assert.equal(srcdocs.length, 2);
  for (const s of srcdocs) assert.ok(!/<script/i.test(s) && !/<[a-z]/i.test(s), 'srcdoc is attribute-escaped');
  // Members and viewers cannot edit campaigns; another workspace cannot touch this one.
  const member = await addUser(t, 'member');
  assert.equal((await member.act({ action: 'add-block', campaign_id: k.id, block_type: 'divider' })).statusCode, 403);
  const viewer = await addUser(t, 'viewer');
  assert.equal((await viewer.act({ action: 'add-block', campaign_id: k.id, block_type: 'divider' })).statusCode, 403);
  const other = await tenant();
  assert.equal((await other.owner.act({ action: 'add-block', campaign_id: k.id, block_type: 'divider' })).statusCode, 404);
});

test('sending stays OFF: build, save, preview and snapshot make zero transport calls and queue no send job', async () => {
  const calls = [];
  out.setTransport(async (m) => { calls.push(m); return { sent: true, response: 'fake' }; }, { configured: true });
  const t = await tenant();
  await consentingContact(t, 'Pat Moore', 'pat@example.com');
  await consentingContact(t, 'Lee Carter', 'lee@example.com');
  const k = await t.owner.must({ action: 'save-campaign', name: 'Fall tune-up', subject: 'Roof check', channel: 'email' });
  await t.owner.must({ action: 'add-block', campaign_id: k.id, block_type: 'button', label: 'Book', url: 'https://example.com/book' });
  await t.owner.read(`&edit=${k.id}`);
  await t.owner.b.get(`/crm/campaigns?project=${t.projectId}&edit=${k.id}`);
  const snap = await t.owner.must({ action: 'snapshot', campaign_id: k.id, confirm: '1' });
  assert.equal(snap.eligible, 2);
  assert.equal(snap.rendered, 2, 'each draft got its own rendered HTML');
  const send = await t.owner.act({ action: 'send-campaign', campaign_id: k.id, confirm: '1' });
  assert.equal(send.statusCode, 409, 'Send is refused while Outbound email is off');
  assert.match(send.json().error, /Outbound email is off/);
  assert.equal(calls.length, 0, 'no transport call at all');
  assert.equal((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_email_send'")).n, 0, 'no send job queued');
  const msgs = await q('SELECT status, body_html, link_urls, click_token FROM crm_messages WHERE campaign_id=?', [k.id]);
  assert.equal(msgs.length, 2);
  for (const m of msgs) {
    assert.equal(m.status, 'draft');
    assert.match(m.click_token, /^[a-f0-9]{32}$/);
    assert.deepEqual(JSON.parse(m.link_urls), ['https://example.com/book']);
    assert.ok(m.body_html.includes(`/k/${m.click_token}/0`), 'the draft links through /k/');
    assert.ok(!m.body_html.includes('href="https://example.com/book"'), 'the real address is not linked directly');
  }
});

test('a campaign saved before the builder keeps its plain body: details-only save, opens as one text block, plain snapshot', async () => {
  const t = await tenant();
  await consentingContact(t, 'Pat Moore', 'pat@example.com');
  const legacy = await t.owner.must({ action: 'save-campaign', name: 'Old style', subject: 'Hello', channel: 'email', body: 'ZqPlain body for {{contact.first_name}}' });
  await t.owner.must({ action: 'save-campaign', campaign_id: legacy.id, name: 'Old style renamed', subject: 'Hello again', channel: 'email' });
  let row = await one('SELECT name, subject, body, blocks FROM crm_campaigns WHERE id=?', [legacy.id]);
  assert.equal(row.body, 'ZqPlain body for {{contact.first_name}}', 'details-only save never replaces the body');
  assert.equal(row.blocks, null);
  assert.equal(row.name, 'Old style renamed');
  const ed = (await t.owner.read(`&edit=${legacy.id}`)).extra.editor;
  assert.deepEqual(ed.blocks.map(b => [b.type, b.text]), [['text', 'ZqPlain body for {{contact.first_name}}']]);
  assert.match(ed.html, /ZqPlain body for Pat/);
  // Snapshot of a plain campaign: drafts keep the jn107 text path (no rendered HTML, no click token).
  const snap = await t.owner.must({ action: 'snapshot', campaign_id: legacy.id, confirm: '1' });
  assert.equal(snap.rendered, 0);
  const m = await one('SELECT body, body_html, click_token FROM crm_messages WHERE campaign_id=?', [legacy.id]);
  assert.equal(m.body, 'ZqPlain body for Pat');
  assert.equal(m.body_html, null); assert.equal(m.click_token, null);
  // A second plain campaign: the first block edit starts from the body, so the message survives.
  const legacy2 = await t.owner.must({ action: 'save-campaign', name: 'Old 2', subject: 'Hi', channel: 'email', body: 'ZqKeep me' });
  await t.owner.must({ action: 'add-block', campaign_id: legacy2.id, block_type: 'divider' });
  row = await one('SELECT body, blocks FROM crm_campaigns WHERE id=?', [legacy2.id]);
  assert.deepEqual(JSON.parse(row.blocks).map(b => b.type), ['text', 'divider']);
  assert.match(row.body, /^ZqKeep me/);
});
