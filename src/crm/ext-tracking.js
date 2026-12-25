// External tracking script (REA-011, migration 307): one <script> tag the owner puts on their own website. It reports page
// views and the forms visitors submit there. A form with an email or phone becomes a contact (source external_form), exactly
// like a lead from a RankHub form; nothing is sent to the visitor. What a stranger can post is validated here: field names and
// values are length-capped, anything that looks like a password, card or ID number is dropped before it is stored, and
// the callers add per-address and per-script rate limits.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, createContact } from './store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';
import { normalizeIngest, raiseIngest } from './workflow-ingest.js';
import { cleanEmail, cleanPhone, cleanName, cleanPage, originAllowed, parseOrigins, TOKEN_RE } from './chat-rules.js';

export const VID_RE = /^[A-Za-z0-9]{16,24}$/;
// Ties a browser's random id to a contact of this project (the row is per project, so another project's contact is never reachable).
async function tieVisitor(db, scope, vid, contactId) {
  await db.run('INSERT INTO crm_ext_visitors (project_id, vid, workspace_id, contact_id) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE contact_id=VALUES(contact_id), workspace_id=VALUES(workspace_id)', [scope.projectId, vid, scope.workspaceId, contactId]);
}
const utmOf = (raw, key) => { try { return String(new URL(String(raw)).searchParams.get(key) || '').slice(0, 120); } catch { return ''; } };
// Pure. The ingest trigger and the data a hit raises, or null when the hit does not carry what the trigger needs.
export function hitTrigger(kind, input, page) {
  if (kind === 'pageview') return page ? ['funnel_website_pageview', { url: page, title: '', referrer: cleanPage(input.ref), utm_source: utmOf(input.page, 'utm_source'), utm_medium: utmOf(input.page, 'utm_medium'), utm_campaign: utmOf(input.page, 'utm_campaign') }] : null;
  if (kind === 'video') return ['video_tracking', { video_id: input.video, video_title: input.title, percent: input.percent, url: page }];
  if (kind === 'event') return ['external_tracking_event', { event_name: input.name, value: input.value, url: page }];
  return null;
}
async function raiseForVisitor(scope, vid, kind, input, page) {
  const trig = hitTrigger(kind, input, page);
  if (!trig) return false;
  try {
    const payload = normalizeIngest(trig[0], trig[1]);
    return await tx(async (db) => {
      const v = await db.get('SELECT contact_id FROM crm_ext_visitors WHERE project_id=? AND workspace_id=? AND vid=?', [scope.projectId, scope.workspaceId, vid]);
      if (!v) return false;
      const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [v.contact_id, scope.workspaceId, scope.projectId]);
      return c ? raiseIngest(db, scope, trig[0], c.id, { ...payload, source: 'tracking_script' }) : false;
    });
  } catch (e) { if (e.crm || e.status) return false; throw e; }
}
export const MAX_FIELDS = 40;
export const MAX_VALUE = 500;
const SENSITIVE_NAME = /pass|pwd|card|cc[-_ ]?num|cvv|cvc|ssn|social|secret|token|iban|routing|account[-_ ]?num|auth|otp|pin\b/i;
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const cardLike = (v) => /^\d{13,19}$/.test(String(v).replace(/[ -]/g, '')) && luhn(String(v).replace(/[ -]/g, ''));
function luhn(d) { let s = 0; let alt = false; for (let i = d.length - 1; i >= 0; i--) { let n = Number(d[i]); if (alt) { n *= 2; if (n > 9) n -= 9; } s += n; alt = !alt; } return s % 10 === 0; }

/** Pure. Returns { fields, dropped } where fields is a plain object of safe strings. */
export function cleanFormFields(input) {
  const out = {}; let dropped = 0;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { fields: out, dropped };
  for (const [rawName, rawValue] of Object.entries(input).slice(0, MAX_FIELDS * 2)) {
    if (Object.keys(out).length >= MAX_FIELDS) { dropped++; continue; }
    const name = String(rawName).replace(CTRL, ' ').trim().slice(0, 60);
    if (!/^[\w .\-[\]]{1,60}$/.test(name) || SENSITIVE_NAME.test(name)) { dropped++; continue; }
    if (rawValue !== null && typeof rawValue === 'object') { dropped++; continue; }
    const value = String(rawValue ?? '').replace(CTRL, ' ').replace(/[<>]/g, '').trim().slice(0, MAX_VALUE);
    if (cardLike(value)) { dropped++; continue; }
    out[name] = value;
  }
  return { fields: out, dropped };
}

/** Pure. Finds the person in a bag of form fields. Never throws; an unusable value is simply absent. */
export function pickIdentity(fields) {
  const entries = Object.entries(fields);
  const by = (re) => entries.find(([k, v]) => re.test(k) && v)?.[1] || '';
  let email = cleanEmail(by(/e-?mail/i)).value || '';
  if (!email) email = entries.map(([, v]) => cleanEmail(v)).find((r) => r.value)?.value || '';
  const phone = cleanPhone(by(/phone|tel|mobile|cell/i)).value || '';
  const first = by(/first/i); const last = by(/last|surname/i);
  const full = by(/^(full[-_ ]?)?name$/i) || [first, last].filter(Boolean).join(' ');
  const name = cleanName(full).value || '';
  return { email, phone, name };
}

export const scriptTag = (appUrl, token) => `<script async src="${String(appUrl).replace(/\/$/, '')}/x/t/${token}.js"></script>`;

/** The script served to the owner's site. ES5, no dependencies, sends by beacon so a page leaving never loses the report. */
export function trackingScript(token, appUrl) {
  const base = JSON.stringify(String(appUrl).replace(/\/$/, ''));
  return `(function(){try{
var T=${JSON.stringify(token)},B=${base},U=B+"/x/t/"+T+"/hit";
function send(o){try{var s=JSON.stringify(o);if(navigator.sendBeacon&&navigator.sendBeacon(U,new Blob([s],{type:"text/plain"})))return;fetch(U,{method:"POST",body:s,headers:{"Content-Type":"text/plain"},keepalive:true,mode:"cors"}).catch(function(){})}catch(e){}}
var V="";try{V=localStorage.getItem("rh_v")||"";if(!/^[A-Za-z0-9]{16,24}$/.test(V)){var a=new Uint8Array(12);(window.crypto||window.msCrypto).getRandomValues(a);V="";for(var j=0;j<a.length;j++)V+=("0"+a[j].toString(16)).slice(-2);localStorage.setItem("rh_v",V)}}catch(x){V=""}
var S=send;send=function(o){if(V)o.vid=V;S(o)};
send({kind:"pageview",page:location.href,ref:document.referrer});
window.rankhub=window.rankhub||{};window.rankhub.track=function(n,v){try{send({kind:"event",page:location.href,name:String(n||"").slice(0,64),value:v==null?"":String(v).slice(0,120)})}catch(x){}};
(function(){var seen={};function mark(v){try{var d=v.duration;if(!d||!isFinite(d))return;var p=Math.floor(v.currentTime/d*100),id=v.getAttribute("data-rh-video")||v.currentSrc||v.src||"video";id=String(id).replace(/[^A-Za-z0-9_.:-]/g,"_").slice(-64);var cuts=[25,50,75,100];for(var k=0;k<cuts.length;k++){var c=cuts[k],key=id+":"+c;if(p>=c&&!seen[key]){seen[key]=1;send({kind:"video",page:location.href,video:id,title:String(v.title||document.title||"").slice(0,120),percent:c})}}}catch(x){}}
document.addEventListener("timeupdate",function(e){if(e.target&&e.target.tagName==="VIDEO")mark(e.target)},true);document.addEventListener("ended",function(e){if(e.target&&e.target.tagName==="VIDEO")mark(e.target)},true)})();
document.addEventListener("submit",function(e){try{var f=e.target;if(!f||f.tagName!=="FORM")return;var d={},els=f.elements;
for(var i=0;i<els.length;i++){var el=els[i];if(!el.name||el.disabled)continue;var t=(el.type||"").toLowerCase();
if(t==="password"||t==="file"||t==="hidden"||t==="submit"||t==="button"||t==="image"||t==="reset")continue;
if((t==="checkbox"||t==="radio")&&!el.checked)continue;d[el.name]=el.value}
send({kind:"form",page:location.href,fields:d})}catch(x){}},true);
}catch(e){}})();`;
}

export async function trackingFor(scope) {
  return one('SELECT project_id, token, enabled, allowed_origins, create_contacts FROM crm_ext_tracking WHERE workspace_id = ? AND project_id = ?', [scope.workspaceId, scope.projectId]);
}
export async function trackingByToken(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  const t = await one('SELECT project_id, workspace_id, token, enabled, allowed_origins, create_contacts FROM crm_ext_tracking WHERE token = ?', [token]);
  return t && Number(t.enabled) ? t : null;
}
export async function turnOn(scope) {
  const token = crypto.randomBytes(16).toString('hex');
  await q("INSERT INTO crm_ext_tracking (project_id, workspace_id, token, enabled, allowed_origins) VALUES (?,?,?,1,'') ON DUPLICATE KEY UPDATE enabled = 1", [scope.projectId, scope.workspaceId, token]);
  return trackingFor(scope);
}
export async function saveTracking(scope, input) {
  const origins = parseOrigins(input.allowed_origins);
  if (origins.error) throw Object.assign(new Error(origins.error), { status: 400, scoring: true });
  const r = await q('UPDATE crm_ext_tracking SET enabled = ?, allowed_origins = ?, create_contacts = ? WHERE project_id = ? AND workspace_id = ?', [input.enabled === '0' || input.enabled === false ? 0 : 1, origins.value.join(','), input.create_contacts === '0' || input.create_contacts === false ? 0 : 1, scope.projectId, scope.workspaceId]);
  if (!r.affectedRows) throw Object.assign(new Error('Turn tracking on first.'), { status: 404, scoring: true });
  return { ok: true };
}
export async function newToken(scope) {
  const token = crypto.randomBytes(16).toString('hex');
  const r = await q('UPDATE crm_ext_tracking SET token = ? WHERE project_id = ? AND workspace_id = ?', [token, scope.projectId, scope.workspaceId]);
  if (!r.affectedRows) throw Object.assign(new Error('Turn tracking on first.'), { status: 404, scoring: true });
  return { token };
}
export async function recentEvents(scope, limit = 50) {
  return q('SELECT e.id, e.kind, e.page_url, e.referrer, e.payload, e.contact_id, e.note, e.created_at, c.name AS contact_name FROM crm_ext_events e LEFT JOIN crm_contacts c ON c.id = e.contact_id AND c.workspace_id = e.workspace_id WHERE e.workspace_id = ? AND e.project_id = ? ORDER BY e.id DESC LIMIT ?', [scope.workspaceId, scope.projectId, Math.max(1, Math.min(200, Number(limit) || 50))]);
}
export async function eventCounts(scope) {
  const r = await q("SELECT kind, COUNT(*) AS n FROM crm_ext_events WHERE workspace_id = ? AND project_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY kind", [scope.workspaceId, scope.projectId]);
  return Object.fromEntries(r.map((x) => [x.kind, Number(x.n)]));
}

/**
 * One report from the owner's site. Returns { status, body }. `limits.newContact()` is called only when a contact would be created,
 * so the caller can cap how many leads one address starts.
 */
export async function recordHit(token, origin, input, limits = {}) {
  const t = await trackingByToken(token);
  if (!t) return { status: 404, body: { error: 'not_found' } };
  if (!originAllowed(t.allowed_origins, origin)) return { status: 403, body: { error: 'origin_not_allowed' } };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { status: 400, body: { error: 'bad_request' } };
  const kind = ['form', 'pageview', 'video', 'event'].includes(input.kind) ? input.kind : null;
  if (!kind) return { status: 400, body: { error: 'bad_request' } };
  const scope = { workspaceId: t.workspace_id, projectId: t.project_id, userId: null };
  const page = cleanPage(input.page);
  const referrer = cleanPage(input.ref);
  const vid = VID_RE.test(String(input.vid || '')) ? String(input.vid) : '';
  if (kind === 'pageview' || kind === 'video' || kind === 'event') {
    // W4.1 GHL-447 / 451 / 456: the same browser that once submitted a form (its random id is tied to a contact) raises the matching
    // workflow trigger. An anonymous browser is only counted.
    const row = kind === 'pageview' ? [page.slice(0, 255), referrer.slice(0, 255), null] : [page.slice(0, 255), '', JSON.stringify(kind === 'video' ? { video: String(input.video || '').slice(0, 64), percent: Number(input.percent) || 0 } : { name: String(input.name || '').slice(0, 64) }).slice(0, 500)];
    await q('INSERT INTO crm_ext_events (workspace_id, project_id, kind, page_url, referrer, payload) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, kind, ...row]);
    if (Math.random() < 0.01) await q("DELETE FROM crm_ext_events WHERE workspace_id = ? AND project_id = ? AND created_at < DATE_SUB(NOW(), INTERVAL 90 DAY) LIMIT 500", [scope.workspaceId, scope.projectId]);
    if (vid) await raiseForVisitor(scope, vid, kind, input, page);
    return { status: 200, body: { ok: true } };
  }
  const { fields, dropped } = cleanFormFields(input.fields);
  if (!Object.keys(fields).length) return { status: 200, body: { ok: true } };
  const who = pickIdentity(fields);
  let contactId = null; let note = dropped ? `${dropped} field${dropped === 1 ? '' : 's'} left out` : '';
  const classified = classifyEmail(who.email);
  const storedEmail = classified.email || '';
  if (Number(t.create_contacts) && (storedEmail || who.phone || isPlaceholderReason(classified.reason)) && (!limits.newContact || await limits.newContact())) {
    try {
      const made = await tx(async (db) => {
        const had = storedEmail ? await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1', [scope.projectId, scope.workspaceId, storedEmail]) : null;
        // Typing someone's email into a form proves nothing, so an existing contact is never tied to this browser (that would let a
        // stranger's page views start workflows for them). Only a contact this submission created is tied.
        if (had) return { existing: true };
        const contact = await createContact(db, scope, { name: who.name || 'Website visitor', email: storedEmail || null, phone: who.phone, source: 'external_form' });
        if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scope, contact.id, classified, who.email);
        if (vid) await tieVisitor(db, scope, vid, contact.id);
        return { contact };
      });
      if (made.contact) contactId = made.contact.id; else note = `${note ? `${note}; ` : ''}the email matches an existing contact, so no new contact was made`;
    } catch (e) { if (!e.crm) throw e; note = `${note ? `${note}; ` : ''}no contact made: ${e.message}`.slice(0, 200); }
  }
  await q('INSERT INTO crm_ext_events (workspace_id, project_id, kind, page_url, referrer, payload, contact_id, note) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, 'form', page.slice(0, 255), referrer.slice(0, 255), JSON.stringify(fields).slice(0, 8000), contactId, note.slice(0, 200)]);
  return { status: 200, body: { ok: true } };
}
