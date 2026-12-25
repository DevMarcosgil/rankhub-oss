// test/crm.lane-l-qr.test.js - lane L (2026-11-13): QR folders, bulk rename and zip download, service and rental codes, business card page.
// Needs MariaDB. Scenarios:
//  S4 Realty office assistant prints yard signs: makes a folder "Yard signs", moves codes in, renames them in bulk, downloads the folder as a zip.
//  S5 CRR office manager makes a QR for one service's booking page and one for a rental listing, both counted.
//  S6 An agent makes a business card page, prints its QR code, and a homeowner opens it on a phone and saves the contact.
// Flags off: no folders, no zip route, no card page, a service kind is not a kind.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const ALL = ['qrPlus', 'qrCardPage'];
const setFlags = (on) => { for (const k of ALL) config.crm[k] = on; };
setFlags(true);
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { crc32 } = await import('../src/util/zip-store.js');
const svcs = await import('../src/crm/calendar-services.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); setFlags(true); app = await buildApp({ logger: false }); });
after(async () => { setFlags(false); await app?.close(); await closePool(); });
beforeEach(async () => { setFlags(true); await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `laneq${seq}@example.com`, password: 'longenough123', workspaceName: `LaneQ ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `laneq${seq}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const post = (payload) => b.post(`/crm/qr-codes?format=json&project=${projectId}`, payload);
  const must = async (payload) => { const r = await post(payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  return { workspaceId, userId, projectId, b, post, must };
}
// the entries of a stored zip: [{ name, size, crc }] read from the central directory, and the data to check the crc
function readZip(buf) {
  const end = buf.lastIndexOf(Buffer.from('504b0506', 'hex'));
  assert.ok(end >= 0, 'a zip end record');
  const n = buf.readUInt16LE(end + 10); let p = buf.readUInt32LE(end + 16); const out = [];
  for (let i = 0; i < n; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const size = buf.readUInt32LE(p + 24); const nl = buf.readUInt16LE(p + 28); const off = buf.readUInt32LE(p + 42); const crc = buf.readUInt32LE(p + 16);
    const name = buf.subarray(p + 46, p + 46 + nl).toString('latin1');
    const data = buf.subarray(off + 30 + buf.readUInt16LE(off + 26), off + 30 + buf.readUInt16LE(off + 26) + size);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    out.push({ name, size, data }); p += 46 + nl;
  }
  return out;
}

test('S4: yard signs: folder, move, bulk rename, zip of the folder as png and svg', async () => {
  const t = await tenant();
  const a = await t.must({ action: 'save-qr', name: 'Sign Main St', target_url: 'https://example.com/a' });
  const b2 = await t.must({ action: 'save-qr', name: 'Sign Oak Ave', target_url: 'https://example.com/b' });
  await t.must({ action: 'save-qr', name: 'Truck', target_url: 'https://example.com/c' });
  const f = await t.must({ action: 'create-qr-folder', name: 'Yard signs' });
  assert.equal((await t.post({ action: 'create-qr-folder', name: 'yard SIGNS' })).statusCode, 409);
  const moved = await t.must({ action: 'move-qr', qr_ids: `${a.id},${b2.id}`, folder_id: f.id });
  assert.equal(moved.moved, 2);
  const ren = await t.must({ action: 'rename-qr', qr_ids: `${a.id},${b2.id}`, find: 'Sign', replace: 'Listing' });
  assert.equal(ren.renamed, 2);
  assert.deepEqual((await q('SELECT name FROM crm_qr_codes WHERE workspace_id=? AND folder_id=? ORDER BY id', [t.workspaceId, f.id])).map((r) => r.name), ['Listing Main St', 'Listing Oak Ave']);
  assert.equal((await t.post({ action: 'rename-qr', qr_ids: String(a.id), find: 'Listing', replace: 'x'.repeat(200) })).statusCode, 400, 'a name that is too long changes nothing');
  assert.equal((await one('SELECT name FROM crm_qr_codes WHERE id=?', [a.id])).name, 'Listing Main St');

  const png = await t.b.get(`/crm/qr-download.zip?project=${t.projectId}&folder=${f.id}`);
  assert.equal(png.statusCode, 200);
  assert.equal(png.headers['content-type'], 'application/zip');
  const rows = readZip(png.rawPayload);
  assert.deepEqual(rows.map((r) => r.name).sort(), ['Listing Main St.png', 'Listing Oak Ave.png']);
  assert.ok(rows.every((r) => r.data.subarray(0, 4).toString('hex') === '89504e47'), 'real png files');
  const svg = await t.b.get(`/crm/qr-download.zip?project=${t.projectId}&ids=${a.id}&format=svg`);
  const srows = readZip(svg.rawPayload);
  assert.equal(srows.length, 1);
  assert.match(srows[0].data.toString(), /<svg/);
  const page = await t.b.get(`/crm/qr-codes?project=${t.projectId}&folder=${f.id}`);
  assert.match(page.body, /Listing Main St/);
  assert.doesNotMatch(page.body, /Truck/, 'the folder view shows only its codes');
  // another workspace cannot download these
  const other = await tenant();
  assert.equal((await other.b.get(`/crm/qr-download.zip?project=${other.projectId}&ids=${a.id}`)).statusCode, 404);
  assert.equal((await other.post({ action: 'move-qr', qr_ids: String(a.id), folder_id: f.id })).statusCode, 404);
  // hiding a folder keeps the codes
  await t.must({ action: 'archive-qr-folder', folder_id: f.id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_qr_codes WHERE workspace_id=? AND folder_id IS NULL', [t.workspaceId])).n), 3);
});

test('S5: a counted QR for one service booking page and one for a rental; another project cannot use them', async () => {
  const t = await tenant();
  const cr = await t.b.post(`/crm/calendars?format=json&project=${t.projectId}`, { action: 'create-calendar', name: 'Roof check', duration_minutes: 30, calendar_type: 'service' });
  assert.equal(cr.statusCode, 200, cr.body.slice(0, 300));
  const cal = cr.json().result;
  await svcs.saveService({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId }, { calendar_id: cal.id, name: 'Leak inspection', duration_minutes: 45 });
  const svc = await one('SELECT id FROM crm_services WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  const r = await t.must({ action: 'save-service-qr', name: 'Leak inspection booking', service_id: svc.id });
  const link = await one('SELECT target_url FROM crm_trigger_links WHERE id=? AND workspace_id=? AND project_id=?', [r.link_id, t.workspaceId, t.projectId]);
  assert.match(link.target_url, new RegExp(`/(b/[A-Za-z0-9_-]+|book/[A-Za-z0-9_-]+/[a-z0-9-]+)\\?service=${svc.id}$`));
  assert.ok((await one('SELECT link_id FROM crm_qr_codes WHERE id=?', [r.id])).link_id, 'counted');
  const token = 'a'.repeat(32);
  const lid = Number((await q('INSERT INTO crm_rental_listings (workspace_id, project_id, token, name) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, token, 'Gorge cabin'])).insertId);
  const rr = await t.must({ action: 'save-rental-qr', name: 'Cabin', listing_id: lid });
  assert.match((await one('SELECT target_url FROM crm_trigger_links WHERE id=?', [rr.link_id])).target_url, new RegExp(`/r/${token}$`));
  const other = await tenant();
  assert.equal((await other.post({ action: 'save-service-qr', name: 'x', service_id: svc.id })).statusCode, 404);
  assert.equal((await other.post({ action: 'save-rental-qr', name: 'x', listing_id: lid })).statusCode, 404);
  const page = await t.b.get(`/crm/qr-codes?project=${t.projectId}`);
  assert.match(page.body, /Leak inspection/);
  assert.match(page.body, /Gorge cabin/);
});

test('S6: business card page: made, printed as a QR, opened by a homeowner without signing in, contact saved; off means not found', async () => {
  const t = await tenant();
  const res = await t.must({ action: 'save-card', name: 'Alex Agent', title: 'Broker', business: 'Acme Property Group', phone: '(859) 555-0100', email: 'alex@example.com', website: 'https://acmeproperty.example', intro: 'Buying or selling <b>in Madison County</b>?',
    links: 'Listings | https://acmeproperty.example/listings\nReviews | https://example.com/reviews', hours: 'Mon 9am-5pm\nSat 10am-2pm' });
  assert.match(res.token, /^[a-f0-9]{32}$/);
  assert.equal((await t.post({ action: 'save-card', name: 'Bad', links: 'No bar here' })).statusCode, 400);
  assert.equal((await t.post({ action: 'save-card', name: 'Bad', links: 'x | javascript:alert(1)' })).statusCode, 400);
  assert.equal((await t.post({ action: 'save-card', name: 'Bad', hours: 'Mon 9-5\nMon 10-4' })).statusCode, 400);
  const qr = await t.must({ action: 'card-qr', card_id: res.id });
  assert.ok(qr.target_url.includes('/l/'), 'a counted code through a trigger link');
  const target = (await one('SELECT target_url FROM crm_trigger_links WHERE id=?', [(await one('SELECT link_id FROM crm_qr_codes WHERE id=?', [qr.id])).link_id])).target_url;
  assert.ok(target.endsWith(`/card/${res.token}`));

  const pub = createBrowser(app, {});
  const page = await pub.get(`/card/${res.token}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Alex Agent/);
  assert.match(page.body, /tel:8595550100/);
  assert.match(page.body, /Sat/);
  assert.match(page.body, /Buying or selling &lt;b&gt;in Madison County&lt;\/b&gt;\?/, 'user text is escaped');
  assert.doesNotMatch(page.body, /<b>in Madison/);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  const vcf = await pub.get(`/card/${res.token}/contact.vcf`);
  assert.equal(vcf.statusCode, 200);
  assert.match(vcf.body, /BEGIN:VCARD/);
  assert.match(vcf.body, /Alex Agent/);
  assert.equal((await pub.get(`/card/${'0'.repeat(32)}`)).statusCode, 404);
  await t.must({ action: 'card-active', card_id: res.id, active: '0' });
  assert.equal((await pub.get(`/card/${res.token}`)).statusCode, 404, 'a card that is off looks like a wrong address');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_card_pages WHERE workspace_id=?', [t.workspaceId])).n), 1, 'turned off, not deleted');
  const other = await tenant();
  assert.equal((await other.post({ action: 'card-qr', card_id: res.id })).statusCode, 404);
  assert.equal((await other.post({ action: 'card-active', card_id: res.id, active: '1' })).statusCode, 404);
});

test('flags off: no folder, no zip route, no card page, a service kind is just a typed address', async () => {
  setFlags(false);
  const t = await tenant();
  assert.equal((await t.post({ action: 'create-qr-folder', name: 'X' })).statusCode, 404);
  assert.equal((await t.post({ action: 'save-card', name: 'X' })).statusCode, 404);
  assert.equal((await t.post({ action: 'save-service-qr', name: 'X', service_id: 1 })).statusCode, 404);
  const zip = await t.b.get(`/crm/qr-download.zip?project=${t.projectId}&ids=1`);
  assert.notEqual(zip.statusCode, 200);
  assert.notEqual(zip.headers['content-type'], 'application/zip');
  const token = 'b'.repeat(32);
  await q('INSERT INTO crm_card_pages (workspace_id, project_id, token, name) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, token, 'Hidden']);
  const pub = createBrowser(app, {});
  const card = await pub.get(`/card/${token}`);
  assert.notEqual(card.statusCode, 200, 'the card path is not public with the flag off');
  const page = await t.b.get(`/crm/qr-codes?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /Business card pages|Folders and bulk tools/);
  const r = await t.must({ action: 'save-qr', name: 'Plain', target_url: 'https://example.com/' });
  assert.ok(r.id);
});
