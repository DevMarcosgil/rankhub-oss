// test/crm.lane-l-media.test.js - lane L (2026-11-13): media library extras. Needs MariaDB. Names and emails are fixtures.
// Scenarios (who, what they do, what they expect next):
//  S1 CRR crew lead on a phone sends a roof photo (an iPhone heic) into a folder "Smith roof", the office manager finds it by name,
//     hides a wrong file by mistake and restores it from Hidden files.
//  S2 CRR estimator opens a contact, saves a customer's emailed photo to the contact's files, links a library file, and finds both by search.
//  S3 Owner sends a customer a view-only link to the estimate photos, and sees afterwards how often it was opened.
// Flags off: none of this exists and the library behaves as before.
import { test, before, after, beforeEach } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const ALL = ['mediaLibrary', 'mediaPlus', 'mediaContactFiles', 'mediaPrivacy'];
const setFlags = (on) => { for (const k of ALL) config.crm[k] = on; };
setFlags(true);
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const ml = await import('../src/crm/media-library.js');
const mp = await import('../src/crm/media-plus.js');
const files = await import('../src/field/files.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); setFlags(true); app = await buildApp({ logger: false }); });
after(async () => { setFlags(false); await app?.close(); await closePool(); });
beforeEach(async () => { setFlags(true); await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `lanel${seq}@example.com`, password: 'longenough123', workspaceName: `LaneL ${seq}` });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand one', `lanelone${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand two', `laneltwo${seq}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, p1, p2, b, scope: { workspaceId, projectId: p1, userId } };
}
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('lane l image')]);
const HEIC = Buffer.concat([Buffer.from('00000018', 'hex'), Buffer.from('ftypheic'), Buffer.from('phone photo')]);
const ZIP = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('bundle')]);
function multipart(fields, file) {
  const boundary = `----rhtest${randomBytes(8).toString('hex')}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  if (file) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), file.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (b, p, file, fields = {}) => b.request({ method: 'POST', url: `/crm/media-library?project=${p}&action=upload`, ...multipart(fields, file) });
const form = (b, p, action, fields, tab = 'library') => b.request({ method: 'POST', url: `/crm/media-library?project=${p}&tab=${tab}&action=${action}`, payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const idOf = async (t, name) => Number((await one('SELECT id FROM crm_media WHERE workspace_id=? AND project_id=? AND filename=? ORDER BY id DESC LIMIT 1', [t.workspaceId, t.p1, name])).id);

test('S1: crew lead uploads an iPhone photo into a folder, office finds it by name, restores a hidden file', async () => {
  const t = await tenant();
  const mk = await form(t.b, t.p1, 'create-folder', { name: 'Smith roof' });
  assert.ok([200, 302, 303].includes(mk.statusCode), mk.body.slice(0, 200));
  const folder = await one('SELECT id, name FROM crm_media_folders WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.p1]);
  assert.equal(folder.name, 'Smith roof');
  const dup = await form(t.b, t.p1, 'create-folder', { name: 'smith ROOF' });
  assert.equal(dup.statusCode, 409, 'a folder name is unique per project');

  const up = await upload(t.b, t.p1, { name: 'IMG_0412.heic', data: HEIC }, { folder_id: String(folder.id) });
  assert.ok([200, 302, 303].includes(up.statusCode), up.body.slice(0, 300));
  const photo = await one('SELECT * FROM crm_media WHERE workspace_id=? AND project_id=? AND filename=?', [t.workspaceId, t.p1, 'IMG_0412.heic']);
  assert.equal(photo.kind, 'image');
  assert.equal(photo.mime, 'image/heic');
  assert.equal(Number(photo.folder_id), folder.id);
  await upload(t.b, t.p1, { name: 'estimate.png', data: PNG });
  await upload(t.b, t.p1, { name: 'bundle.zip', data: ZIP });
  assert.equal((await one("SELECT kind FROM crm_media WHERE filename='bundle.zip'")).kind, 'archive');

  const byName = await ml.listMedia(t.scope, { search: 'img_04' });
  assert.deepEqual(byName.map((r) => r.filename), ['IMG_0412.heic']);
  assert.deepEqual((await ml.listMedia(t.scope, { search: '%' })).length, 0, 'a percent sign is text, not a wildcard');
  assert.deepEqual((await ml.listMedia(t.scope, { folder: String(folder.id) })).map((r) => r.filename), ['IMG_0412.heic']);
  assert.equal((await ml.listMedia(t.scope, { folder: 'none' })).length, 2);
  assert.deepEqual((await ml.listMedia(t.scope, { kind: 'archive' })).map((r) => r.filename), ['bundle.zip']);
  const page = await t.b.get(`/crm/media-library?project=${t.p1}&tab=library&q=IMG_04`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /IMG_0412\.heic/);
  assert.doesNotMatch(page.body, /estimate\.png/, 'the search shows only matching files');

  // hide by mistake, restore
  const id = await idOf(t, 'estimate.png');
  await form(t.b, t.p1, 'archive', { media_id: String(id) });
  assert.ok((await ml.listMedia(t.scope, {})).every((r) => r.id !== id));
  const hidden = await t.b.get(`/crm/media-library?project=${t.p1}&tab=hidden`);
  assert.match(hidden.body, /estimate\.png/);
  const back = await form(t.b, t.p1, 'restore', { media_id: String(id) }, 'hidden');
  assert.ok([200, 302, 303].includes(back.statusCode), back.body.slice(0, 200));
  assert.ok((await ml.listMedia(t.scope, {})).some((r) => r.id === id), 'the file is back');

  // hiding a folder keeps its files, under no folder
  await form(t.b, t.p1, 'archive-folder', { folder_id: String(folder.id) });
  assert.equal(Number((await one('SELECT folder_id FROM crm_media WHERE id=?', [photo.id])).folder_id || 0), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media WHERE workspace_id=?', [t.workspaceId])).n), 3, 'nothing was deleted');
});

test('S1b: another project or workspace cannot move, restore or upload into this folder', async () => {
  const t = await tenant(); const other = await tenant();
  const f = await mp.createFolder(t.scope, { name: 'Private' });
  const r = await upload(other.b, other.p1, { name: 'x.png', data: PNG }, { folder_id: String(f.id) });
  assert.equal(r.statusCode, 404, 'a folder of another workspace is not found');
  await upload(t.b, t.p1, { name: 'a.png', data: PNG });
  const id = await idOf(t, 'a.png');
  await assert.rejects(mp.moveMedia({ ...t.scope, projectId: t.p2 }, { media_ids: String(id), folder_id: String(f.id) }), /not found/i);
  await ml.archiveMedia(t.scope, id);
  await assert.rejects(mp.restoreMedia({ ...t.scope, projectId: t.p2 }, { media_id: id }), /not found/i);
});

test('S2: estimator saves a customer attachment to the contact files, links a library file, finds both by search', async () => {
  const t = await tenant();
  const contactId = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.p1, 'Pat Smith', 'pat@example.com'])).insertId);
  const convId = Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [t.workspaceId, t.p1, contactId])).insertId);
  const msgId = Number((await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','in','','Photos','see attached','received')", [t.workspaceId, t.p1, convId])).insertId);
  const put = await files.putBytes(t.scope, PNG);
  const fid = Number((await q("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel) VALUES (?,?,?,?,?,?,?,'ready','email')", [t.workspaceId, t.p1, msgId, 'leak in kitchen.png', 'image/png', put.size_bytes, put.storage_key])).insertId);

  const view = await t.b.get(`/crm/media-library?project=${t.p1}&tab=contact&contact=${contactId}`);
  assert.equal(view.statusCode, 200);
  assert.match(view.body, /leak in kitchen\.png/, 'the attachment is listed on the contact');
  assert.match(view.body, /Pat Smith/);

  const save = await form(t.b, t.p1, 'save-attachment', { file_id: String(fid), contact_id: String(contactId) }, 'contact');
  assert.ok([200, 302, 303].includes(save.statusCode), save.body.slice(0, 300));
  await form(t.b, t.p1, 'save-attachment', { file_id: String(fid), contact_id: String(contactId) }, 'contact');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_media WHERE workspace_id=? AND source='message'", [t.workspaceId])).n), 1, 'saving twice makes one library file');

  await upload(t.b, t.p1, { name: 'estimate Smith.pdf', data: Buffer.from('%PDF-1.4\nx\n%%EOF') });
  const pdf = await idOf(t, 'estimate Smith.pdf');
  await form(t.b, t.p1, 'link-contact', { media_id: String(pdf), contact_id: String(contactId) }, 'contact');
  const all = await mp.contactFiles(t.scope, contactId);
  assert.deepEqual(all.library.map((r) => r.filename).sort(), ['estimate Smith.pdf', 'leak in kitchen.png']);
  assert.deepEqual((await mp.contactFiles(t.scope, contactId, { search: 'estimate' })).library.map((r) => r.filename), ['estimate Smith.pdf']);

  // a contact of another project is not found; an unlink keeps the library file
  await assert.rejects(mp.contactFiles({ ...t.scope, projectId: t.p2 }, contactId), /not found/i);
  await form(t.b, t.p1, 'unlink-contact', { media_id: String(pdf), contact_id: String(contactId) }, 'contact');
  assert.equal((await mp.contactFiles(t.scope, contactId)).library.length, 1);
  assert.ok(await one('SELECT id FROM crm_media WHERE id=?', [pdf]), 'the library file stays');
  // an attachment of a different contact cannot be saved to this one
  const other = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.p1, 'Someone Else'])).insertId);
  await assert.rejects(mp.saveAttachment(t.scope, { file_id: fid, contact_id: other }), /not found/i);
});

test('S3: owner makes a view-only link; the page names files and shows photos with no download link; history counts opens', async () => {
  const t = await tenant();
  await upload(t.b, t.p1, { name: 'front.png', data: PNG });
  await upload(t.b, t.p1, { name: 'estimate.pdf', data: Buffer.from('%PDF-1.4\nx\n%%EOF') });
  const png = await idOf(t, 'front.png'); const pdf = await idOf(t, 'estimate.pdf');
  const res = await form(t.b, t.p1, 'share', { label: 'Your estimate', media_ids: [png, pdf].join(','), view_only: '1' }, 'shares');
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const token = /\/m\/([a-f0-9]{32})/.exec(res.body)[1];
  assert.equal(Number((await one('SELECT view_only FROM crm_media_shares WHERE workspace_id=?', [t.workspaceId])).view_only), 1);
  const pub = createBrowser(app, {});
  const page = await pub.get(`/m/${token}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /estimate\.pdf/);
  assert.doesNotMatch(page.body, new RegExp(`/m/${token}/file/${pdf}`), 'no address for the pdf');
  assert.doesNotMatch(page.body, new RegExp(`href="/m/${token}/file/${png}"`), 'no download link for the photo');
  assert.match(page.body, new RegExp(`/m/${token}/file/${png}\\?inline=1`), 'the photo is shown');
  assert.equal((await pub.get(`/m/${token}/file/${pdf}`)).statusCode, 404);
  assert.equal((await pub.get(`/m/${token}/file/${pdf}?inline=1`)).statusCode, 404, 'view only never serves a pdf');
  assert.equal((await pub.get(`/m/${token}/file/${png}`)).statusCode, 404, 'no plain download of the photo');
  assert.equal((await pub.get(`/m/${token}/file/${png}?inline=1`)).statusCode, 200);
  await pub.get(`/m/${token}`);
  const shareId = Number((await one('SELECT id FROM crm_media_shares WHERE workspace_id=?', [t.workspaceId])).id);
  const sum = (await mp.accessSummary(t.scope)).get(shareId);
  assert.equal(sum.views, 2); assert.equal(sum.downloads, 0); assert.equal(sum.view_only, true);
  const hist = await t.b.get(`/crm/media-library?project=${t.p1}&tab=shares&history=${shareId}`);
  assert.match(hist.body, /Opened the page/);
  assert.match(hist.body, /Looked at a file/);
  const rows = JSON.stringify(await q('SELECT * FROM crm_media_access WHERE workspace_id=?', [t.workspaceId]));
  assert.ok(!rows.includes(token) && !/\d+\.\d+\.\d+\.\d+/.test(rows), 'no token and no address in the history');

  // a normal link still downloads, and counts a download
  const res2 = await form(t.b, t.p1, 'share', { label: 'Plain', media_ids: String(pdf) }, 'shares');
  const token2 = /\/m\/([a-f0-9]{32})/.exec(res2.body)[1];
  assert.equal((await pub.get(`/m/${token2}/file/${pdf}`)).statusCode, 200);
  const id2 = Number((await one('SELECT id FROM crm_media_shares WHERE workspace_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId])).id);
  assert.equal((await mp.accessSummary(t.scope)).get(id2).downloads, 1);
  // another project cannot read this link's history
  await assert.rejects(mp.accessHistory({ ...t.scope, projectId: t.p2 }, shareId), /not found/i);
});

test('flags off: heic and zip are refused, no folder or contact or history action works, a share has no view-only column effect', async () => {
  setFlags(false); config.crm.mediaLibrary = true;
  const t = await tenant();
  const r1 = await upload(t.b, t.p1, { name: 'a.heic', data: HEIC });
  assert.equal(r1.statusCode, 400, 'heic is not on the list with the flag off');
  assert.equal((await upload(t.b, t.p1, { name: 'a.zip', data: ZIP })).statusCode, 400);
  await upload(t.b, t.p1, { name: 'a.png', data: PNG });
  const id = await idOf(t, 'a.png');
  assert.equal((await form(t.b, t.p1, 'create-folder', { name: 'X' })).statusCode, 404);
  assert.equal((await form(t.b, t.p1, 'restore', { media_id: String(id) })).statusCode, 404);
  assert.equal((await form(t.b, t.p1, 'link-contact', { media_id: String(id), contact_id: '1' })).statusCode, 404);
  const res = await form(t.b, t.p1, 'share', { label: 'x', media_ids: String(id), view_only: '1' }, 'shares');
  const token = /\/m\/([a-f0-9]{32})/.exec(res.body)[1];
  assert.equal(Number((await one('SELECT view_only FROM crm_media_shares WHERE workspace_id=?', [t.workspaceId])).view_only), 0);
  const pub = createBrowser(app, {});
  assert.equal((await pub.get(`/m/${token}/file/${id}`)).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_media_access')).n), 0, 'no history is written');
  const page = await t.b.get(`/crm/media-library?project=${t.p1}&q=zzz`);
  assert.match(page.body, /a\.png/, 'the search box does nothing with the flag off');
  assert.doesNotMatch(page.body, /Hidden files|Contact files/);
  const api = await mp.listFolders(t.scope);
  assert.equal(api.length, 0);
});

// ---- review fixes (2026-11-13) ----
const PDF = Buffer.from('%PDF-1.4\nx\n%%EOF');
async function restrictedMember(t) {
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `rep${seq}@example.com`, 'Riley Rep', hashPassword('longenough123'), 'member'])).insertId);
  const fr = await team.createRole({ ...t.scope, role: 'owner' }, { name: `Rep ${seq}`, permissions: ['jobs.view', 'crm.assigned_only'] });
  await team.setUserRole({ ...t.scope, role: 'owner' }, { user_id: id, role_id: fr.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  return { id, b, scope: { workspaceId: t.workspaceId, projectId: t.p1, userId: id, role: 'member' } };
}

test('review: an "only my contacts" login cannot list, save or download another rep\'s message attachments', async () => {
  const t = await tenant();
  const rep = await restrictedMember(t);
  const mkContact = async (name, owner) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, owner_id) VALUES (?,?,?,?)', [t.workspaceId, t.p1, name, owner])).insertId);
  const theirs = await mkContact('Not Mine', null); const mine = await mkContact('Mine Only', rep.id);
  const attach = async (contactId, name) => {
    const convId = Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [t.workspaceId, t.p1, contactId])).insertId);
    const msgId = Number((await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','in','','S','b','received')", [t.workspaceId, t.p1, convId])).insertId);
    const put = await files.putBytes(t.scope, Buffer.concat([PNG, Buffer.from(name)]));
    return Number((await q("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel) VALUES (?,?,?,?,?,?,?,'ready','email')", [t.workspaceId, t.p1, msgId, name, 'image/png', put.size_bytes, put.storage_key])).insertId);
  };
  const fTheirs = await attach(theirs, 'secret.png'); const fMine = await attach(mine, 'mine.png');
  // the owner (unrestricted) saves the other rep's attachment, as in path two of the finding
  await mp.saveAttachment(t.scope, { file_id: fTheirs, contact_id: theirs });
  const saved = await one("SELECT id FROM crm_media WHERE workspace_id=? AND filename='secret.png'", [t.workspaceId]);

  await assert.rejects(mp.contactFiles(rep.scope, theirs), /not found/i);
  await assert.rejects(mp.saveAttachment(rep.scope, { file_id: fTheirs, contact_id: theirs }), /not found/i);
  await assert.rejects(mp.linkContact(rep.scope, { media_id: saved.id, contact_id: theirs }), /not found/i);
  assert.equal((await mp.contactFiles(rep.scope, mine)).attachments.length, 1, 'their own contact still works');
  assert.deepEqual((await mp.contactFiles(t.scope, theirs)).attachments.map((a) => a.name), ['secret.png'], 'the owner is not restricted');

  const page = await rep.b.get(`/crm/media-library?project=${t.p1}&tab=contact`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Mine Only/); assert.doesNotMatch(page.body, /Not Mine/, 'the contact list holds only their contacts');
  // a message-sourced library file linked only to another rep's contact is not in their list or download
  assert.equal((await ml.listMedia(rep.scope)).some((r) => r.filename === 'secret.png'), false);
  assert.equal((await rep.b.get(`/crm/media-library/file/${saved.id}?project=${t.p1}`)).statusCode, 404);
  assert.equal((await ml.listMedia(t.scope)).some((r) => r.filename === 'secret.png'), true);
  assert.equal((await t.b.get(`/crm/media-library/file/${saved.id}?project=${t.p1}`)).statusCode, 200);
  // once linked to a contact they own, they can see it
  await mp.saveAttachment(rep.scope, { file_id: fMine, contact_id: mine });
  const own = await one("SELECT id FROM crm_media WHERE workspace_id=? AND filename='mine.png'", [t.workspaceId]);
  assert.equal((await rep.b.get(`/crm/media-library/file/${own.id}?project=${t.p1}`)).statusCode, 200);
});

test('review round 2: an "only my contacts" login cannot link, unlink, move, hide or restore a message file it cannot see', async () => {
  const t = await tenant();
  const rep = await restrictedMember(t);
  const mkContact = async (name, owner) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, owner_id) VALUES (?,?,?,?)', [t.workspaceId, t.p1, name, owner])).insertId);
  const theirs = await mkContact('Not Mine R2', null); const mine = await mkContact('Mine R2', rep.id);
  const convId = Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [t.workspaceId, t.p1, theirs])).insertId);
  const msgId = Number((await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','in','','S','b','received')", [t.workspaceId, t.p1, convId])).insertId);
  const put = await files.putBytes(t.scope, Buffer.concat([PNG, Buffer.from('r2secret')]));
  const fid = Number((await q("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel) VALUES (?,?,?,?,?,?,?,'ready','email')", [t.workspaceId, t.p1, msgId, 'r2secret.png', 'image/png', put.size_bytes, put.storage_key])).insertId);
  await mp.saveAttachment(t.scope, { file_id: fid, contact_id: theirs });
  const saved = await one("SELECT id FROM crm_media WHERE workspace_id=? AND filename='r2secret.png'", [t.workspaceId]);
  const dl = () => rep.b.get(`/crm/media-library/file/${saved.id}?project=${t.p1}`);

  // the bypass: link the other rep's file to a contact they own, then download it
  assert.equal((await dl()).statusCode, 404);
  await assert.rejects(mp.linkContact(rep.scope, { media_id: saved.id, contact_id: mine }), /not found/i);
  assert.equal((await dl()).statusCode, 404, 'still hidden after the refused link');
  assert.equal((await ml.listMedia(rep.scope)).some((r) => r.filename === 'r2secret.png'), false);
  assert.equal(await one('SELECT media_id FROM crm_media_contacts WHERE media_id=? AND contact_id=?', [saved.id, mine]), null);
  // the owner can still link it to the rep's contact, after which the rep sees it
  await mp.linkContact(t.scope, { media_id: saved.id, contact_id: mine });
  assert.equal((await dl()).statusCode, 200);
  await q('DELETE FROM crm_media_contacts WHERE media_id=? AND contact_id=?', [saved.id, mine]);

  // unlink needs the contact's owner
  await assert.rejects(mp.unlinkContact(rep.scope, { media_id: saved.id, contact_id: theirs }), /not found/i);
  assert.ok(await one('SELECT media_id FROM crm_media_contacts WHERE media_id=? AND contact_id=?', [saved.id, theirs]), 'the other rep\'s link is still there');
  // move, hide and restore do not reach a file they cannot see
  await assert.rejects(mp.moveMedia(rep.scope, { media_id: saved.id, folder_id: '' }), /not found/i);
  await assert.rejects(ml.archiveMedia(rep.scope, saved.id), /not found/i);
  assert.equal((await one('SELECT archived_at FROM crm_media WHERE id=?', [saved.id])).archived_at, null);
  await ml.archiveMedia(t.scope, saved.id);
  await assert.rejects(mp.restoreMedia(rep.scope, { media_id: saved.id }), /not found/i);
  assert.ok((await one('SELECT archived_at FROM crm_media WHERE id=?', [saved.id])).archived_at, 'still hidden');
  await mp.restoreMedia(t.scope, { media_id: saved.id });
});

test('review: restoring a hidden file does not put it back on a live share link', async () => {
  const t = await tenant();
  await upload(t.b, t.p1, { name: 'wrong.png', data: PNG });
  await upload(t.b, t.p1, { name: 'right.pdf', data: PDF });
  const png = await idOf(t, 'wrong.png'); const pdf = await idOf(t, 'right.pdf');
  const res = await form(t.b, t.p1, 'share', { label: 'Customer A', media_ids: [png, pdf].join(','), no_expiry: '1' }, 'shares');
  const token = /\/m\/([a-f0-9]{32})/.exec(res.body)[1];
  const pub = createBrowser(app, {});
  assert.equal((await pub.get(`/m/${token}/file/${png}`)).statusCode, 200);
  await form(t.b, t.p1, 'archive', { media_id: String(png) });
  assert.equal((await pub.get(`/m/${token}/file/${png}`)).statusCode, 404);
  const back = await form(t.b, t.p1, 'restore', { media_id: String(png) }, 'hidden');
  assert.ok([200, 302, 303].includes(back.statusCode), back.body.slice(0, 200));
  assert.equal((await pub.get(`/m/${token}/file/${png}`)).statusCode, 404, 'the restored file is not on the old link');
  assert.doesNotMatch((await pub.get(`/m/${token}`)).body, /wrong\.png/);
  assert.equal((await pub.get(`/m/${token}/file/${pdf}`)).statusCode, 200, 'the other file stays on the link');
  assert.ok((await ml.listMedia(t.scope)).some((r) => r.filename === 'wrong.png'), 'it is back in the library');
});

test('review: a view-only link stays view only after CRM_MEDIA_PRIVACY is turned off', async () => {
  const t = await tenant();
  await upload(t.b, t.p1, { name: 'front.png', data: PNG });
  await upload(t.b, t.p1, { name: 'estimate.pdf', data: PDF });
  const png = await idOf(t, 'front.png'); const pdf = await idOf(t, 'estimate.pdf');
  const res = await form(t.b, t.p1, 'share', { label: 'View', media_ids: [png, pdf].join(','), view_only: '1' }, 'shares');
  const token = /\/m\/([a-f0-9]{32})/.exec(res.body)[1];
  config.crm.mediaPrivacy = false;
  const pub = createBrowser(app, {});
  const page = await pub.get(`/m/${token}`);
  assert.doesNotMatch(page.body, new RegExp(`href="/m/${token}/file/${pdf}"`));
  assert.equal((await pub.get(`/m/${token}/file/${pdf}`)).statusCode, 404);
  assert.equal((await pub.get(`/m/${token}/file/${pdf}?inline=1`)).statusCode, 404);
  assert.equal((await pub.get(`/m/${token}/file/${png}`)).statusCode, 404);
  assert.equal((await pub.get(`/m/${token}/file/${png}?inline=1`)).statusCode, 200);
});

test('review: the staff file route answers byte ranges (iPhone video) and a contact can be found by name', async () => {
  const t = await tenant();
  await upload(t.b, t.p1, { name: 'clip.png', data: PNG });
  const id = await idOf(t, 'clip.png');
  const url = `/crm/media-library/file/${id}?project=${t.p1}&inline=1`;
  const whole = await t.b.get(url);
  assert.equal(whole.statusCode, 200); assert.equal(whole.headers['accept-ranges'], 'bytes');
  const part = await t.b.request({ method: 'GET', url, headers: { range: 'bytes=0-9' } });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], `bytes 0-9/${PNG.length}`);
  assert.equal(Number(part.headers['content-length']), 10);
  const tail = await t.b.request({ method: 'GET', url, headers: { range: 'bytes=-4' } });
  assert.equal(tail.statusCode, 206); assert.equal(tail.headers['content-range'], `bytes ${PNG.length - 4}-${PNG.length - 1}/${PNG.length}`);
  assert.equal((await t.b.request({ method: 'GET', url, headers: { range: `bytes=${PNG.length + 5}-` } })).statusCode, 416);
  config.crm.mediaPlus = false;
  assert.equal((await t.b.request({ method: 'GET', url, headers: { range: 'bytes=0-9' } })).statusCode, 200, 'flag off: the whole file, as before');

  config.crm.mediaPlus = true;
  for (let i = 0; i < 3; i++) await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.p1, i === 1 ? 'Williams Roofing' : `Zed ${i}`]);
  const found = await t.b.get(`/crm/media-library?project=${t.p1}&tab=contact&cs=William`);
  assert.match(found.body, /Williams Roofing/); assert.doesNotMatch(found.body, /Zed 0/);
});
