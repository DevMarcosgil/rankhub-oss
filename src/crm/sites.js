// Trigger links, URL redirect lists and QR codes (GHL lane batch B6).
// A trigger link is /l/<code>; in a message it carries ?k=<contact key>, an HMAC of the contact id, so a click can be
// tied to the contact without exposing or accepting raw ids. A click is counted, can add a tag and fires the
// "Trigger Link Clicked" workflow trigger, then redirects to the saved target. Redirect lists are for websites we run:
// exported as Apache/Nginx rules and checked live with plain GET requests (no write, no spend).
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { csvCell } from '../util/csv.js';
import { emitEvent } from './events.js';
import { vcardText } from '../sites/blocks.js';
import { renderTimers } from '../sites/timer-merge.js';
import { UNSUB_CHANNELS, UNSUB_LABELS, applyUnsubscribe } from './unsub-links.js'; // W4.1 D-A3-047
import { APP_QR_KIND, storeFor } from './qr-app.js'; // W5.5 D-A4-086: App Store and Google Play routing
import { bookingKeyOf, customPath } from './calendar.js'; // GHL parity W5.5 (D-A4-087): the readable booking address

const reader = { all: q, get: one, run: q };
export function safeUrl(v, label = 'Address') {
  const s = String(v || '').trim();
  let u;
  try { u = new URL(s); } catch { fail(400, `${label} must be a full web address starting with https://`); }
  if (!['http:', 'https:'].includes(u.protocol) || s.length > 1000) fail(400, `${label} must be an http(s) address`);
  return u.toString();
}
const secret = () => config.sessionSecret || 'dev-only-secret';
export const contactKey = (linkCode, contactId) => `${contactId}.${crypto.createHmac('sha256', secret()).update(`link:${linkCode}:${contactId}`).digest('hex').slice(0, 20)}`;
function contactFromKey(linkCode, k) {
  const m = /^(\d{1,15})\.([a-f0-9]{20})$/.exec(String(k || ''));
  if (!m) return null;
  const want = contactKey(linkCode, Number(m[1])).split('.')[1];
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2])) ? Number(m[1]) : null;
}
export const linkUrl = (code, contactId = null) => `${config.appUrl}/l/${code}${contactId ? `?k=${contactKey(code, contactId)}` : ''}`;

// ---------- trigger links ----------
export async function listLinks(scope) {
  return (await q('SELECT * FROM crm_trigger_links WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 200', [scope.workspaceId, scope.projectId]))
    .map((l) => ({ ...l, url: linkUrl(l.code), merge_field: `{{link.${l.code}}}` }));
}
export async function saveLink(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Link name' });
  const target = safeUrl(input.target_url, 'Destination');
  const tag = String(input.add_tag || '').trim().toLowerCase().slice(0, 50);
  return tx(async (db) => {
    if (input.link_id) {
      const l = await db.get('SELECT id FROM crm_trigger_links WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.link_id, 'Link'), scope.workspaceId, scope.projectId]);
      if (!l) fail(404, 'Link not found');
      await db.run('UPDATE crm_trigger_links SET name=?, target_url=?, add_tag=?, archived_at=? WHERE id=?', [name, target, tag, ['1', 'true', 'on'].includes(input.archived) ? new Date() : null, l.id]);
      return { id: l.id };
    }
    const code = crypto.randomBytes(5).toString('hex');
    const r = await db.run('INSERT INTO crm_trigger_links (workspace_id, project_id, code, name, target_url, add_tag) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, code, name, target, tag]);
    await activity(db, scope, 'trigger_link.created', r.insertId, name);
    return { id: r.insertId, code, url: linkUrl(code) };
  });
}
// W4.1 D-A3-047: one ready-made unsubscribe link per channel (sms, email, whatsapp, gmb, facebook, all). Existing live ones are kept.
export async function makeUnsubscribeLinks(scope, input) {
  const target = safeUrl(input.target_url, 'Page the contact lands on');
  const want = String(input.channels || UNSUB_CHANNELS.join(',')).split(',').map((c) => c.trim()).filter((c) => UNSUB_CHANNELS.includes(c));
  if (!want.length) fail(400, `Choose from ${UNSUB_CHANNELS.join(', ')}`);
  return tx(async (db) => {
    const made = [];
    for (const ch of [...new Set(want)]) {
      if (await db.get("SELECT id FROM crm_trigger_links WHERE workspace_id=? AND project_id=? AND link_kind='unsubscribe' AND unsub_channel=? AND archived_at IS NULL LIMIT 1", [scope.workspaceId, scope.projectId, ch])) continue;
      const code = crypto.randomBytes(5).toString('hex');
      const r = await db.run("INSERT INTO crm_trigger_links (workspace_id, project_id, code, name, target_url, add_tag, link_kind, unsub_channel) VALUES (?,?,?,?,?,'','unsubscribe',?)", [scope.workspaceId, scope.projectId, code, `Unsubscribe: ${UNSUB_LABELS[ch]}`, target, ch]);
      await activity(db, scope, 'trigger_link.created', r.insertId, `Unsubscribe: ${UNSUB_LABELS[ch]}`);
      made.push({ id: r.insertId, code, channel: ch, merge_field: `{{link.${code}}}` });
    }
    return { made: made.length, links: made };
  });
}
// Public click. Returns the redirect target or null when the link is unknown/archived.
export async function clickLink(code, k, visitor, userAgent = '') {
  if (!/^[a-f0-9]{10}$/.test(String(code))) return null;
  const l = await one('SELECT * FROM crm_trigger_links WHERE code=? AND archived_at IS NULL', [code]);
  if (!l) return null;
  const scope = { workspaceId: l.workspace_id, projectId: l.project_id, userId: null };
  let contactId = contactFromKey(code, k);
  await tx(async (db) => {
    if (contactId && !await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL', [contactId, l.workspace_id, l.project_id])) contactId = null;
    await db.run('INSERT INTO crm_link_clicks (workspace_id, project_id, link_id, contact_id, visitor_hash) VALUES (?,?,?,?,?)', [l.workspace_id, l.project_id, l.id, contactId, crypto.createHash('sha256').update(`${secret()}:${visitor}`).digest('hex')]);
    await db.run('UPDATE crm_trigger_links SET clicks=clicks+1 WHERE id=?', [l.id]);
    if (contactId && l.link_kind === 'unsubscribe') await applyUnsubscribe(db, scope, contactId, l.unsub_channel, l.name); // W4.1 D-A3-047
    if (contactId) {
      if (l.add_tag && (await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [l.workspace_id, contactId, l.add_tag])).affectedRows) {
        await emitEvent(db, scope, 'contact_tag', contactId, { tag: l.add_tag, change: 'added', link_id: l.id });
      }
      await emitEvent(db, scope, 'trigger_link_clicked', contactId, { link_id: l.id });
      await activity(db, scope, 'trigger_link.clicked', contactId, l.name);
    }
  });
  return storeFor(l, userAgent); // W5.5: an app code sends iPhone/iPad and Android to their store; every other link is target_url
}
export async function linkStats(scope, linkId) {
  return q(`SELECT k.contact_id, c.name AS contact_name, COUNT(*) AS clicks, MAX(k.created_at) AS last_click FROM crm_link_clicks k LEFT JOIN crm_contacts c ON c.id=k.contact_id AND c.workspace_id=k.workspace_id
    WHERE k.workspace_id=? AND k.project_id=? AND k.link_id=? GROUP BY k.contact_id, c.name ORDER BY clicks DESC LIMIT 100`, [scope.workspaceId, scope.projectId, idOf(linkId, 'Link')]);
}
// {{link.<code>}} in a draft becomes the contact's personal tracked URL.
export async function renderLinks(scope, text, contactId) {
  text = await renderTimers(scope, text, contactId); // lane 11: {{timer.<token>}} becomes that contact's countdown image
  const codes = [...new Set([...String(text).matchAll(/\{\{\s*link\.([a-f0-9]{10})\s*\}\}/g)].map((m) => m[1]))];
  if (!codes.length) return String(text);
  const rows = await q(`SELECT code FROM crm_trigger_links WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND code IN (${codes.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...codes]);
  const known = new Set(rows.map((r) => r.code));
  return String(text).replace(/\{\{\s*link\.([a-f0-9]{10})\s*\}\}/g, (_, c) => (known.has(c) ? linkUrl(c, contactId) : ''));
}

// ---------- URL redirects ----------
function sourcePath(v) {
  let s = String(v || '').trim();
  try { if (/^https?:\/\//i.test(s)) { const u = new URL(s); s = u.pathname + u.search; } } catch { /* fall through */ }
  if (!s.startsWith('/')) s = `/${s}`;
  if (!/^\/[^\s"'<>]*$/.test(s) || s.length > 300 || s === '/') fail(400, 'Source must be a path on your site such as /old-page');
  // GHL-725: //host or /\host is another site, not a path on this one (an open redirect when served).
  if (/^\/[/\\]/.test(s)) fail(400, 'A path on your site cannot start with // or /\\');
  return s;
}
export async function listRedirects(scope) {
  return q('SELECT * FROM crm_redirects WHERE workspace_id=? AND project_id=? ORDER BY source_path LIMIT 1000', [scope.workspaceId, scope.projectId]);
}
export async function saveRedirect(scope, input) {
  const src = sourcePath(input.source_path);
  const target = /^\//.test(String(input.target_url || '').trim()) ? sourcePath(input.target_url) : safeUrl(input.target_url, 'Destination');
  const code = [301, 302].includes(Number(input.status_code)) ? Number(input.status_code) : 301;
  if (target === src) fail(400, 'A page cannot redirect to itself');
  return tx(async (db) => {
    // Refuse a direct loop A -> B -> A within this project.
    const back = await db.get('SELECT id FROM crm_redirects WHERE project_id=? AND source_path=? AND target_url=?', [scope.projectId, target, src]);
    if (back) fail(409, 'That would create a redirect loop');
    // GHL-725: a longer loop (A -> B -> C -> A) and the same page under another spelling (/a to /a/ or /a?x=1) are refused too, up to 10 hops.
    if (target.startsWith('/')) {
      const land = (p) => { try { return new URL(p, 'https://x.invalid').pathname.replace(/\/+$/, '') || '/'; } catch { return p; } };
      const home = land(src);
      let cur = land(target);
      for (let i = 0; i < 10 && cur; i++) {
        if (cur === home) fail(409, 'That would create a redirect loop');
        const next = await db.get('SELECT target_url FROM crm_redirects WHERE project_id=? AND source_path=?', [scope.projectId, cur]);
        cur = next && String(next.target_url).startsWith('/') ? land(next.target_url) : '';
      }
    }
    // GHL-726: an update names the redirect by id (scoped to this workspace and project); the source path stays unique.
    if (input.redirect_id) {
      const cur = await db.get('SELECT id FROM crm_redirects WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.redirect_id, 'Redirect'), scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Redirect not found');
      if (await db.get('SELECT id FROM crm_redirects WHERE project_id=? AND source_path=? AND id<>?', [scope.projectId, src, cur.id])) fail(409, 'A redirect from that page already exists');
      await db.run("UPDATE crm_redirects SET source_path=?, target_url=?, status_code=?, last_check_status='', last_check_detail='' WHERE id=? AND workspace_id=? AND project_id=?", [src, target, code, cur.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'redirect.saved', null, `${src} -> ${target} (${code})`);
      return { id: cur.id, source_path: src, target_url: target, status_code: code };
    }
    await db.run(`INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE target_url=VALUES(target_url), status_code=VALUES(status_code), last_check_status='', last_check_detail=''`, [scope.workspaceId, scope.projectId, src, target, code]);
    await activity(db, scope, 'redirect.saved', null, `${src} -> ${target} (${code})`);
    const made = await db.get('SELECT id FROM crm_redirects WHERE project_id=? AND source_path=?', [scope.projectId, src]);
    return { id: made?.id ?? null, source_path: src, target_url: target, status_code: code };
  });
}
export async function deleteRedirect(scope, input) {
  const r = await q('DELETE FROM crm_redirects WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.redirect_id, 'Redirect'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Redirect not found');
  return { deleted: true };
}
export function exportRules(rows, format = 'apache') {
  const esc = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (format === 'nginx') return rows.map((r) => `location = ${r.source_path} { return ${r.status_code} ${r.target_url}; }`).join('\n');
  if (format === 'csv') return ['source,target,type', ...rows.map((r) => [r.source_path, r.target_url, r.status_code].map(csvCell).join(','))].join('\r\n');
  return ['# RankHub URL redirects', 'RewriteEngine On', ...rows.map((r) => `RewriteRule ^${esc(r.source_path.slice(1))}$ ${r.target_url} [R=${r.status_code},L]`)].join('\n');
}
// Live check: GET the source on the project's domain without following redirects; compare status + Location.
export async function checkRedirects(scope, domain, { fetchFn = fetch, limit = 50 } = {}) {
  const host = String(domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const rows = (await listRedirects(scope)).slice(0, limit);
  // BUG-069: no redirects means nothing was checked; say so instead of 'Saved.' (and send no request at all).
  if (!rows.length) return { checked: 0, ok: 0, results: [], message: 'Nothing to check: add a redirect first.' };
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) fail(400, 'This project has no website domain to check');
  const out = [];
  for (const r of rows) {
    let status = 'error'; let detail = '';
    try {
      const res = await fetchFn(`https://${host}${r.source_path}`, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'RankHub redirect check' }, signal: AbortSignal.timeout(10000) });
      const loc = res.headers.get('location') || '';
      const want = /^\//.test(r.target_url) ? `https://${host}${r.target_url}` : r.target_url;
      const abs = loc ? new URL(loc, `https://${host}${r.source_path}`).toString() : '';
      if (res.status === r.status_code && abs.replace(/\/$/, '') === want.replace(/\/$/, '')) { status = 'ok'; detail = `${res.status} -> ${abs}`; }
      else if ([301, 302, 307, 308].includes(res.status)) { status = 'mismatch'; detail = `${res.status} -> ${abs || '(no Location)'}`; }
      else { status = 'missing'; detail = `${res.status}, no redirect`; }
    } catch (e) { detail = String(e.message || e).slice(0, 200); }
    await q('UPDATE crm_redirects SET last_check_status=?, last_check_detail=?, last_checked_at=NOW() WHERE id=?', [status, detail.slice(0, 300), r.id]);
    out.push({ source_path: r.source_path, status, detail });
  }
  return { checked: out.length, ok: out.filter((x) => x.status === 'ok').length, results: out };
}

// ---------- QR codes ----------
export async function listQr(scope) {
  // Lane 11: scans of a tracked code are the clicks on its trigger link; a contact-card code has no address to count.
  // W5.4: destination is where a counted (dynamic) code goes now, and unique_scans counts people (one per visitor hash), not clicks.
  return q(`SELECT c.*, COALESCE(l.clicks, 0) AS scans, l.target_url AS destination,
      (SELECT COUNT(DISTINCT k.visitor_hash) FROM crm_link_clicks k WHERE k.link_id=c.link_id AND k.workspace_id=c.workspace_id AND k.project_id=c.project_id) AS unique_scans
    FROM crm_qr_codes c LEFT JOIN crm_trigger_links l ON l.id=c.link_id AND l.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
// Optionally routes the QR through a new trigger link so scans are counted.
// Lane 11: kind=vcard makes a contact card (name, phone, email, business, website) that a phone offers to save.
// W5.4 (GHL-721): more kinds. url, review (a review page you own the address of), form (a form's public address) and pay (a payment link you made)
// are addresses: counted ones go through a trigger link, so the destination can be changed after the code is printed. call, sms and email carry the
// phone number or address itself, so they cannot be counted or changed.
export const QR_KINDS = ['url', 'review', 'form', 'pay', 'vcard', 'call', 'sms', 'email', APP_QR_KIND];
const QR_LABEL = { review: 'Review link', form: 'Form', pay: 'Payment link', call: 'Call', sms: 'Text message', email: 'Email', app: 'App store' };
export async function saveQr(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const kind = QR_KINDS.includes(input.kind) ? input.kind : 'url';
  if (input.kind === 'booking' && config.crm.qrBooking) {
    // GHL parity W5.5 (D-A4-087): one counted code for one calendar's booking page. The address is made from the calendar here,
    // never typed, and the calendar must belong to this workspace and project. The code is a counted URL, so its scans show in qrStats.
    const cal = await one('SELECT id, slug, token FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.calendar_id, 'Calendar'), scope.workspaceId, scope.projectId]);
    if (!cal) fail(404, 'Calendar not found');
    const key = await bookingKeyOf(reader, scope.workspaceId, { create: true });
    const href = (key && cal.slug && customPath(key, cal.slug)) || `/b/${cal.token}`;
    const l = await saveLink(scope, { name: `QR: ${name}`, target_url: `${config.appUrl}${href}` });
    const r = await q('INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, l.url, l.id, 'url']);
    return { id: r.insertId, target_url: l.url, kind: 'url', calendar_id: cal.id };
  }
  if (['call', 'sms', 'email'].includes(kind)) {
    let payload; let shown;
    if (kind === 'email') {
      const email = str(input.email, { max: 120, min: 1, label: 'Email' });
      if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) fail(400, 'Enter a valid email');
      const subject = str(input.message, { max: 160, label: 'Subject' });
      payload = `mailto:${email}${subject ? `?subject=${encodeURIComponent(subject)}` : ''}`; shown = email;
    } else {
      const phone = str(input.phone, { max: 30, min: 1, label: 'Phone' });
      if (!/^\+?[0-9().\-\s]{3,30}$/.test(phone)) fail(400, 'Enter a valid phone number');
      const digits = phone.replace(/[^0-9+]/g, '');
      const body = str(input.message, { max: 160, label: 'Message' });
      payload = kind === 'call' ? `tel:${digits}` : `sms:${digits}${body ? `?body=${encodeURIComponent(body)}` : ''}`; shown = phone;
    }
    const r = await q('INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind, payload) VALUES (?,?,?,?,NULL,?,?)', [scope.workspaceId, scope.projectId, name, `${QR_LABEL[kind]}: ${shown}`.slice(0, 1000), kind, payload]);
    return { id: r.insertId, kind };
  }
  if (input.kind === 'vcard') {
    const card = {
      name: str(input.card_name, { max: 80, min: 1, label: 'Contact name' }), phone: str(input.card_phone, { max: 30, label: 'Phone' }), email: str(input.card_email, { max: 120, label: 'Email' }),
      org: str(input.card_org, { max: 80, label: 'Business' }), url: input.card_url ? safeUrl(input.card_url, 'Website') : '',
    };
    if (card.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(card.email)) fail(400, 'Enter a valid email');
    if (card.phone && !/^\+?[0-9().\-\s]{3,30}$/.test(card.phone)) fail(400, 'Enter a valid phone number');
    const payload = vcardText(card);
    const r = await q("INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind, payload) VALUES (?,?,?,?,NULL,'vcard',?)", [scope.workspaceId, scope.projectId, name, `Contact card: ${card.name}`.slice(0, 1000), payload]);
    return { id: r.insertId, kind: 'vcard' };
  }
  if (kind === APP_QR_KIND) {
    // W5.5 D-A4-086: a counted code whose scans go to the App Store, Google Play or the fallback page, by the phone that scans it.
    const ios = input.ios_url ? safeUrl(input.ios_url, 'App Store address') : '';
    const android = input.android_url ? safeUrl(input.android_url, 'Google Play address') : '';
    if (!ios && !android) fail(400, 'Give an App Store address, a Google Play address or both');
    const fallback = input.target_url ? safeUrl(input.target_url, 'Destination') : (ios || android);
    const l = await saveLink(scope, { name: `QR: ${name}`, target_url: fallback });
    await q('UPDATE crm_trigger_links SET ios_url=?, android_url=? WHERE id=? AND workspace_id=? AND project_id=?', [ios || null, android || null, l.id, scope.workspaceId, scope.projectId]);
    const r = await q('INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, l.url, l.id, APP_QR_KIND]);
    return { id: r.insertId, target_url: l.url, kind: APP_QR_KIND };
  }
  let target = safeUrl(input.target_url, 'Destination');
  let linkId = null;
  if (['1', 'true', 'on'].includes(input.track)) {
    const l = await saveLink(scope, { name: `QR: ${name}`, target_url: target });
    linkId = l.id; target = l.url;
  }
  const r = await q('INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, target, linkId, kind === 'vcard' ? 'url' : kind]);
  return { id: r.insertId, target_url: target, kind: kind === 'vcard' ? 'url' : kind };
}
// Lane 11: many codes at once from lines of "name | address" (a spreadsheet column pasted in). All lines are checked first,
// so one bad line makes none of them.
export async function saveQrBulk(scope, input) {
  const lines = String(input.bulk || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length) fail(400, 'Paste at least one line: name | https://address');
  if (lines.length > 100) fail(400, 'Use up to 100 codes at a time');
  const rows = lines.map((line, i) => {
    const [name, ...rest] = line.split('|');
    if (!name?.trim() || !rest.length) fail(400, `Line ${i + 1} needs "name | https://address"`);
    return { name: str(name, { max: 120, min: 1, label: `Name on line ${i + 1}` }), target_url: safeUrl(rest.join('|').trim(), `Address on line ${i + 1}`) };
  });
  const made = [];
  for (const row of rows) made.push((await saveQr(scope, { ...row, track: input.track })).id);
  return { created: made.length, ids: made };
}
// W5.4 (GHL-721): change where a counted code goes. The printed picture stays the same; only the trigger link's saved address changes.
// A code without counting has the address inside the picture, so it cannot be changed.
export async function updateQr(scope, input) {
  const target = safeUrl(input.target_url, 'Destination');
  const code = await one('SELECT id, name, link_id, kind FROM crm_qr_codes WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.qr_id, 'QR code'), scope.workspaceId, scope.projectId]);
  if (!code) fail(404, 'QR code not found');
  if (!code.link_id) fail(409, 'This code has its address inside the picture, so it cannot be changed. Make a counted code to be able to change it later');
  const r = await q('UPDATE crm_trigger_links SET target_url=? WHERE id=? AND workspace_id=? AND project_id=?', [target, code.link_id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'The counted link behind this code is gone');
  if (input.name) await q('UPDATE crm_qr_codes SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [str(input.name, { max: 120, min: 1, label: 'Name' }), code.id, scope.workspaceId, scope.projectId]);
  return { id: code.id, target_url: target };
}
// W5.4 (GHL-724): scans of one code: total, people (unique), by day for 30 days, last scan, and how many came from a known contact.
export async function qrStats(scope, input) {
  const code = await one('SELECT id, name, link_id FROM crm_qr_codes WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.qr_id, 'QR code'), scope.workspaceId, scope.projectId]);
  if (!code) fail(404, 'QR code not found');
  if (!code.link_id) return { id: code.id, name: code.name, counted: false, scans: 0, unique_scans: 0, from_contacts: 0, last_scan: null, series: [] };
  const args = [scope.workspaceId, scope.projectId, code.link_id];
  const t = (await q('SELECT COUNT(*) AS scans, COUNT(DISTINCT visitor_hash) AS people, COUNT(contact_id) AS known, MAX(created_at) AS last_scan FROM crm_link_clicks WHERE workspace_id=? AND project_id=? AND link_id=?', args))[0] || {};
  const series = await q('SELECT DATE(created_at) AS d, COUNT(*) AS n FROM crm_link_clicks WHERE workspace_id=? AND project_id=? AND link_id=? AND created_at >= (NOW() - INTERVAL 30 DAY) GROUP BY DATE(created_at) ORDER BY d', args);
  return { id: code.id, name: code.name, counted: true, scans: Number(t.scans) || 0, unique_scans: Number(t.people) || 0, from_contacts: Number(t.known) || 0, last_scan: t.last_scan || null, series: series.map((r) => ({ day: new Date(r.d).toISOString().slice(0, 10), scans: Number(r.n) })) };
}
// GHL parity W5.5 (D-A4-087): the calendars a booking-page code can point at (none when the flag is off).
export async function qrCalendarChoices(scope) {
  if (!config.crm.qrBooking) return [];
  return q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY id LIMIT 200', [scope.workspaceId, scope.projectId]);
}
export async function deleteQr(scope, input) {
  const r = await q('DELETE FROM crm_qr_codes WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.qr_id, 'QR code'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'QR code not found');
  return { deleted: true };
}
export { reader };
