// src/realty/lux-photos.js — pure rules for the Listing photos screen (/pm/listing-photos, 2026-11-01). RankHub is only the
// screen; the lux-photo API on the VPS (jarvis projects/lux-photo/app/api) stores the listings, runs the edits on Marcos's
// laptop GPU and owns the disclosure gate. Nothing here talks to the network or the database, so tests load it bare.
// The caps mirror lux-photo's api/config.py (max_batch_files 40, max_batch_bytes 300 MB, max_upload_bytes 60 MB) and the
// extensions mirror api/routers/photos.py ALLOWED; lux checks them again, these only give a friendly answer first.

export const MB = 1024 * 1024;
export const LUX_CAPS = Object.freeze({ maxFiles: 40, maxBatchBytes: 300 * MB, maxFileBytes: 60 * MB });
export const LUX_EXTENSIONS = Object.freeze(['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'raf']);
export const LUX_ACCEPT = 'image/*,' + LUX_EXTENSIONS.map((e) => `.${e}`).join(',');
export const LOOKS = Object.freeze(['airy', 'natural', 'warm']);
export const LOOK_LABELS = Object.freeze({ airy: 'Airy (bright and light)', natural: 'Natural', warm: 'Warm' });
// lux-photo api/deliver.py SETS: mls and web. Anything else is a 404 there.
export const SETS = Object.freeze({
  mls: { label: 'MLS set', note: 'JPEG, 2400 px on the long edge, camera details removed, plain file names.' },
  web: { label: 'Web set', note: 'WebP, 1600 px on the long edge, for the website and social posts.' },
});
// lux-photo api/routers/photos.py KINDS. The content type RankHub sends is fixed here, never copied from upstream.
export const FILE_KINDS = Object.freeze({ mls: 'image/jpeg', web: 'image/webp', before: 'image/jpeg', report: 'application/json', manifest: 'application/json' });
const ORIGINAL_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif' };

// A lux id is uuid4().hex[:12] today; accept a little more so a future id format does not break links, but nothing that
// could change the path (no slash, dot or percent).
export const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
export const validVersion = (v) => v === 'latest' || validId(v);

export function luxConfigured(cfg) {
  if (!cfg || typeof cfg.apiUrl !== 'string' || typeof cfg.adminToken !== 'string' || !cfg.adminToken) return false;
  try { const u = new URL(cfg.apiUrl); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
}

export const extOf = (name) => { const m = /\.([A-Za-z0-9]+)$/.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; };
export const originalType = (name) => ORIGINAL_TYPES[extOf(name)] || 'application/octet-stream';
const mb = (n) => `${Math.round(n / MB)} MB`;
export const plainSize = (n) => (n >= MB ? `${(n / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// One message for the first rule a drop breaks, or null when it may go. files: [{ name, size }].
export function checkDrop(files, caps = LUX_CAPS) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return 'Choose at least one photo.';
  if (list.length > caps.maxFiles) return `That is ${list.length} photos. Send at most ${caps.maxFiles} at a time; split them into smaller drops.`;
  const bad = list.filter((f) => !LUX_EXTENSIONS.includes(extOf(f.name)));
  if (bad.length) return `${bad[0].name || 'A file'} is not a photo the editor reads. Use ${LUX_EXTENSIONS.map((e) => e.toUpperCase()).join(', ')}.`;
  const big = list.find((f) => Number(f.size) > caps.maxFileBytes);
  if (big) return `${big.name} is ${plainSize(Number(big.size))}. Each photo must be ${mb(caps.maxFileBytes)} or less.`;
  const empty = list.find((f) => Number(f.size) === 0);
  if (empty) return `${empty.name} is empty. Choose it again from the camera roll.`;
  const total = list.reduce((s, f) => s + Number(f.size || 0), 0);
  if (total > caps.maxBatchBytes) return `These photos add up to ${plainSize(total)}. One drop may be ${mb(caps.maxBatchBytes)} at most; send them in two drops.`;
  return null;
}

// A file name as it goes into the outbound multipart header: no quote, backslash or line break can end the header early.
export const headerFilename = (name) => String(name || 'photo').replace(/[\r\n]+/g, ' ').replace(/["\\]/g, '_').slice(0, 200) || 'photo';

// Queue words (lux-photo web QueueCard STAGE, in our words).
export const STAGE_LABELS = Object.freeze({
  queued: 'Waiting for the photo editor', leased: 'Picked up by the photo editor', downloading: 'Getting the photo', verticals: 'Straightening walls',
  tone: 'Light and colour', gate: 'Disclosure check', uploading: 'Sending the result back', done: 'Done', failed: 'Did not finish',
});
export const STATUS_LABELS = Object.freeze({ queued: 'Waiting', leased: 'Started', running: 'Working', done: 'Done', failed: 'Failed' });
const STATUS_TONE = { queued: '', leased: 'warn', running: 'warn', done: 'good', failed: 'bad' };
export const ACTIVE = new Set(['queued', 'leased', 'running']);

export function jobView(j) {
  const status = String(j?.status || '');
  const progress = Math.max(0, Math.min(100, Math.round(Number(j?.progress) || 0)));
  return {
    id: String(j?.id || ''), name: String(j?.filename || j?.kind || 'photo'), status, statusLabel: STATUS_LABELS[status] || status || 'Unknown',
    tone: STATUS_TONE[status] || '', stage: STAGE_LABELS[j?.stage] || String(j?.stage || ''), progress,
    attempt: Number(j?.attempts) > 1 ? Number(j.attempts) : 0, error: j?.error ? String(j.error).slice(0, 500) : '', active: ACTIVE.has(status),
  };
}

export function queueView(raw) {
  const jobs = (Array.isArray(raw?.jobs) ? raw.jobs : []).map(jobView);
  const worker = raw?.worker || {};
  return { jobs, active: jobs.filter((j) => j.active).length, online: worker.online === true, lastSeen: worker.last_seen ? String(worker.last_seen) : null };
}

// QA chips for one version (lux-photo web QaChips): status first, then the room, then what failed, needs a look or is a note.
const QA_TONE = { PASS: 'good', REVIEW: 'warn', FAIL: 'bad' };
const QA_LABEL = { PASS: 'Passed checks', REVIEW: 'Needs a look', FAIL: 'Failed checks' };
export function chipsFor(v) {
  if (!v) return [];
  const r = v.record || {};
  const out = [{ label: QA_LABEL[v.qa_status] || (v.qa_status ? String(v.qa_status) : 'Not checked'), tone: QA_TONE[v.qa_status] || '' }];
  if (v.class) out.push({ label: String(v.class), tone: '' });
  const tilt = r.stats?.tilt_deg;
  if (typeof tilt === 'number' && Number.isFinite(tilt)) out.push({ label: `tilt ${tilt.toFixed(1)}°`, tone: '' });
  if (typeof r.style_score === 'number' && Number.isFinite(r.style_score)) out.push({ label: `style ${r.style_score.toFixed(2)}`, tone: '' });
  if (Number(v.gate_rc) !== 0 && v.gate_rc != null) out.push({ label: 'Disclosure check failed', tone: 'bad' });
  if (v.disclosure_required) out.push({ label: 'Changed: needs disclosure', tone: 'accent' });
  for (const f of [].concat(r.fails || [])) out.push({ label: String(f), tone: 'bad' });
  for (const f of [].concat(r.reviews || [])) out.push({ label: String(f), tone: 'warn' });
  for (const f of [].concat(r.warnings || [])) out.push({ label: String(f), tone: '' });
  return out;
}

// The problems a 409 from deliver listed travel to the page in one query value (base64url JSON), capped so a URL stays short.
export function encodeNotice(notice) {
  const n = { problems: [].concat(notice?.problems || []).map((p) => String(p).slice(0, 300)).slice(0, 40), message: notice?.message ? String(notice.message).slice(0, 300) : '' };
  return Buffer.from(JSON.stringify(n), 'utf8').toString('base64url');
}
export function decodeNotice(s) {
  if (typeof s !== 'string' || !s || s.length > 16000) return null;
  try {
    const n = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    const problems = Array.isArray(n?.problems) ? n.problems.filter((p) => typeof p === 'string').map((p) => p.slice(0, 300)).slice(0, 40) : [];
    const message = typeof n?.message === 'string' ? n.message.slice(0, 300) : '';
    return problems.length || message ? { problems, message } : null;
  } catch { return null; }
}

// Form values -> lux bodies. disclose is only ever what the person chose: the create form always sends it, the edit form
// sends the value it showed (disclose_was) beside the choice, and the PATCH carries disclose only when the two differ.
const bool = (v) => v === true || v === '1' || v === 'on' || v === 'true' || v === 'yes';
export function createBody(form) {
  const look = LOOKS.includes(form?.look) ? form.look : null;
  if (!look) throw Object.assign(new Error('Pick a look: airy, natural or warm.'), { crm: true, statusCode: 400 });
  return { address: String(form?.address ?? '').trim().slice(0, 300), look, disclose: bool([].concat(form?.disclose ?? '0').pop()) };
}
export function patchBody(form) {
  const out = {};
  if (form?.address != null) out.address = String(form.address).trim().slice(0, 300);
  if (form?.look != null && form.look !== '') {
    if (!LOOKS.includes(form.look)) throw Object.assign(new Error('Pick a look: airy, natural or warm.'), { crm: true, statusCode: 400 });
    out.look = form.look;
  }
  if (form?.disclose != null && form?.disclose_was != null) {
    const want = bool(form.disclose); const was = bool(form.disclose_was);
    if (want !== was) out.disclose = want;
  }
  return out;
}

// Safe download name from lux's Content-Disposition, else ours.
export function zipName(contentDisposition, fallback) {
  const m = /filename="([^"]{1,200})"/.exec(String(contentDisposition || ''));
  const raw = m ? m[1] : fallback;
  const clean = String(raw).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return /\.zip$/i.test(clean) ? clean : `${clean || 'photos'}.zip`;
}

// Who may open the screen. The lux-photo service holds ONE company's listings behind ONE admin key, so it is never shown to
// another tenant: the owner (internal) workspace only, Property Management on, and the workspace owner or an admin.
export function accessProblem({ plan, isAdmin, hasPm }) {
  if (!hasPm) return { status: 403, message: 'Property Management is not enabled for this workspace.' };
  if (plan !== 'internal') return { status: 403, message: "Listing photos uses the company's own photo service, so it opens only in the owner workspace." };
  if (!isAdmin) return { status: 403, message: 'Listing photos is for the workspace owner and admins.' };
  return null;
}

export const PAGE = '/pm/listing-photos';
export const pageUrl = (params = {}) => {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
  const s = qs.toString();
  return s ? `${PAGE}?${s}` : PAGE;
};
