// Beattyville facility public page: facility.example.com serves the two-key
// maintenance page (Elder Key = full scope incl. bid costs, materials and assignees;
// Volunteer Key = own jobs and cards only, zero costs, zero inventory, zero history).
// Host-based like installHostRouting for sites: an onRequest hook registered before the
// session and CSRF hooks, so the facility domain never sees the app's own pages.
// Key handling (owner decision Dec 9, 2026): the elder view requires the Elder PIN —
// the value stored (sha256-hashed) as elder_key_hash on the facility page row
// (field_facility_pages, set via the field/facility page-save action). ?key=<PIN>
// matching that hash is the oversight view; anything else is the volunteer view,
// narrowed to ?name=<volunteer name>. Before this change the literal ?key=elder
// opened the elder view; it no longer does. The volunteer view is the safe default:
// it shows nothing until a name matches an assignment.
//
// Population (Dec 9, 2026 redesign): the project list is read live from the real board
// (field_jobs + field_estimates + field_estimate_items + field_photos for project 21),
// enriched with the facility program's own records (titles, scope notes, safety
// controls) from beattyville-estimates-and-forms.js. Nothing is invented: a job with no
// priced estimate renders "estimate pending", a job with no photos renders an honest
// empty gallery, and if the board cannot be read the page says so instead of guessing.
// Login sessions (owner decision Dec 9, 2026): the page opens on a login screen
// with an Elder / Volunteer toggle; the chosen role's PIN (the same stored hashes)
// is checked once and a signed, HttpOnly cookie (bvf_auth, 30 days) keeps the
// device signed in until Log Out clears it. The ?key=<Elder PIN> deep link keeps
// working for shared links and does not set a cookie. The login form submits as
// GET /login (verified Dec 9, 2026: reading the raw POST body inside this
// onRequest hook hangs behind the LiteSpeed proxy, so the PIN rides the query
// string exactly like the deep link does, and /login immediately redirects to
// the clean / with only the cookie carrying the session).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  BEATTYVILLE_FACILITY,
  buildTwoKeyPublicView,
  buildPublicJobsFromBoard,
  buildJobDetailView,
  classifyJobStatus,
  formatFacilityDate,
  formatFacilityMoney,
} from '../facility/beattyville-pilot-pack.js';
import { stripMetadata } from '../field/exif-strip.js';
import { docPdf } from '../engines/doc-pdf.js';
import { BEATTYVILLE_CARD_BODIES } from '../facility/beattyville-card-bodies.js';
import { BEATTYVILLE_BACKLOG_JOBS, BEATTYVILLE_FACILITY as PROGRAM_FACILITY } from '../facility/beattyville-estimates-and-forms.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { keyMatches, facilityCalendarData } from '../field/maintenance.js';

// Elder access is PIN-gated: 'elder' only when the supplied key matches the
// facility page's stored elder_key_hash; every other case is the volunteer view.
export function resolveKeyRole(keyParam, elderKeyHash) {
  return keyParam && keyMatches(elderKeyHash, keyParam) ? 'elder' : 'volunteer';
}

const SESSION_COOKIE = 'bvf_auth';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // the login is stored for 30 days

// Beta access (owner decision Dec 9, 2026, supersedes the PIN gate for now): the
// page opens on two tiles — Elder View / Volunteer View — and clicking one enters
// that view with no PIN, so there is zero friction while Marcos presents it to
// the brothers. The PIN machinery stays in place; set this to false to bring the
// PIN login screen back.
const BETA_OPEN_ACCESS = true;

const PDF_BRAND = { name: 'Sample Community Facility Maintenance', color: '#33507e' };
const money = (cents) => (Number.isInteger(cents) ? cents / 100 : null);

// Live project-sheet document for one board job, built from the same detail view
// the page renders — so the PDF always reflects the current job record. Costs
// appear only when the caller's view shows them (detail.materials is null for
// the volunteer view by construction).
export function buildJobPdfDoc(detail, generatedAt = new Date().toISOString(), photos = []) {
  const job = detail.job;
  const sections = [];
  const kpis = [
    { label: 'Status', value: job.status || '—' },
    { label: 'Requested', value: detail.requested_label || '—' },
    { label: 'Assigned', value: job.assigned_volunteer || '—' },
  ];
  if (detail.materials) kpis.push({ label: 'Estimate total', value: detail.materials.total_label || '—' });
  const overviewTables = [];
  if (detail.scope.description || detail.scope.notes) {
    overviewTables.push({
      columns: [{ key: 'line', label: 'Scope of work' }],
      rows: [detail.scope.description, detail.scope.notes].filter(Boolean).map((line) => ({ line })),
    });
  }
  if (detail.jha.controls.length) {
    overviewTables.push({
      columns: [{ key: 'line', label: 'Safety controls (JHA)' }],
      rows: detail.jha.controls.map((line) => ({ line })),
    });
  }
  sections.push({ title: 'Project overview', kpis, tables: overviewTables });
  if (detail.materials) {
    sections.push({
      title: 'Estimate & materials',
      kpis: [],
      tables: [{
        columns: [
          { key: 'description', label: 'Description' },
          { key: 'quantity', label: 'Qty' },
          { key: 'unit', label: 'Unit' },
          { key: 'unit_price', label: 'Unit price', kind: 'usd' },
          { key: 'line_total', label: 'Line total', kind: 'usd' },
        ],
        rows: detail.materials.lines.map((l) => ({
          description: l.description || '',
          quantity: l.quantity ?? '—',
          unit: l.unit || '',
          unit_price: money(l.unit_price_cents),
          line_total: money(l.line_total_cents),
        })),
        note: `Total: ${detail.materials.total_label || ''}`,
      }],
    });
  } else if (detail.estimate_pending) {
    sections.push({ title: 'Estimate & materials', kpis: [], tables: [], state: 'empty', message: 'Estimate pending — no priced estimate on this job yet.' });
  }
  // Photos (owner order Dec 9, 2026): when the job has photos on file, the sheet
  // carries them as small thumbnails. No photos on file = no section, nothing faked.
  if (Array.isArray(photos) && photos.length) {
    sections.push({ title: 'Photos', kpis: [], tables: [], imageGroups: [{ images: photos }] });
  }
  return {
    brand: PDF_BRAND,
    title: job.title,
    subtitle: `Project sheet${job.job_code ? ` · ${job.job_code}` : ''} · Sample Community Facility, 100 Facility Way, Sampletown, KY 40001`,
    generatedAt,
    sections,
  };
}

// Live task-card document in the exact format of the congregation's own card
// documents (Drive, "0_JW Do Not Touch" / Beattyville / Maintenance): TASK +
// Frequency + Building Address header, Safety Reminders with the two DC-82 /
// DC-85 checkbox questions, the full Task Instructions, Notes/Additional
// Repairs Needed, and the Task Version footer. Card bodies are the branch-
// issued text in beattyville-card-bodies.js, reproduced verbatim. Cards with
// no stored body (future facilities) fall back to the generic rendering.
export function buildCardPdfDoc(card, generatedAt = new Date().toISOString()) {
  const body = BEATTYVILLE_CARD_BODIES[card.card_code] || null;
  if (!body) {
    return {
      brand: PDF_BRAND,
      title: card.task_name,
      subtitle: `Task card ${card.card_code} · ${card.sf_group} · Sample Community Facility, 100 Facility Way, Sampletown, KY 40001`,
      generatedAt,
      sections: [{
        title: 'Task card',
        kpis: [
          { label: 'Card', value: card.card_code },
          { label: 'Group', value: card.sf_group || '—' },
          { label: 'Assigned', value: card.assigned_volunteer || '(unassigned)' },
          { label: 'Frequency', value: card.frequency || '—' },
        ],
        tables: [
          { columns: [{ key: 'line', label: 'Card-Only Rule' }], rows: [{ line: card.card_only_rule || '' }] },
          { columns: [{ key: 'line', label: 'Safety gates' }], rows: (card.safety_gates || []).map((line) => ({ line })) },
        ],
      }],
    };
  }
  const title = body.doc_task || card.task_name;
  const lines = (text) => String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const box = (text) => '[ ] ' + String(text || '').replace(/^[☐\[\] ]+/, '');
  return {
    brand: PDF_BRAND,
    title,
    subtitle: `Task card ${card.card_code} · ${card.sf_group} · Sample Community Facility`,
    generatedAt,
    sections: [
      {
        title: 'Task',
        kpis: [
          { label: 'TASK', value: title },
          { label: 'Frequency', value: card.frequency || body.doc_frequency || '—' },
          { label: 'Building Address', value: '100 Facility Way, Sampletown, KY 40001' },
          { label: 'Assigned', value: card.assigned_volunteer || '(unassigned)' },
        ],
        tables: [],
      },
      {
        title: 'Safety Reminders',
        kpis: [],
        tables: [
          { columns: [{ key: 'line', label: 'Safety Reminders' }], rows: lines(body.safety).map((line) => ({ line })) },
          { columns: [{ key: 'line', label: 'Before you start' }], rows: [{ line: box(body.q1) }, { line: box(body.q2) }] },
        ],
      },
      {
        title: 'Task Instructions',
        kpis: [],
        tables: [
          { columns: [{ key: 'line', label: 'Task Instructions' }], rows: lines(body.instructions).map((line) => ({ line })) },
        ],
      },
      {
        title: 'Notes/Additional Repairs Needed',
        kpis: [],
        tables: [
          { columns: [{ key: 'line', label: 'Notes/Additional Repairs Needed' }], rows: [{ line: body.contact }, { line: card.card_only_rule || '' }] },
        ],
      },
      {
        title: 'Task Version',
        kpis: [
          { label: 'Task Version Created By', value: body.created_by },
          { label: 'Version Creation Date', value: body.version_date },
        ],
        tables: [],
      },
    ],
  };
}

export function signSessionToken({ role, name }, secret, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ r: role, n: name || '', exp: now + SESSION_TTL_MS }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', String(secret || '')).update(`bvf:${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(value, secret, now = Date.now()) {
  const raw = String(value || '');
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = raw.slice(0, dot);
  const sig = Buffer.from(raw.slice(dot + 1));
  const expected = Buffer.from(createHmac('sha256', String(secret || '')).update(`bvf:${payload}`).digest('base64url'));
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if ((data.r !== 'elder' && data.r !== 'volunteer') || !Number.isFinite(data.exp) || data.exp < now) return null;
    return { role: data.r, name: String(data.n || '') };
  } catch { return null; }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

let hallPhotoCache = null;
async function hallPhoto() {
  if (!hallPhotoCache) hallPhotoCache = await readFile(new URL('../facility/assets/beattyville-hall.jpg', import.meta.url));
  return hallPhotoCache;
}

const HOST = BEATTYVILLE_FACILITY.public_domain;
const PROGRAM_BY_JOB_ID = new Map(BEATTYVILLE_BACKLOG_JOBS.map((j) => [j.jobId, j]));
const CONTACT = { phone: PROGRAM_FACILITY.coordinatorPhone, email: PROGRAM_FACILITY.coordinatorEmail };

function parseJsonCol(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

// The latest job spawned by a maintenance card belongs to that card's
// volunteer. Unassigned jobs never become visible to the volunteer view.
const volunteerForJob = `(SELECT r.assignee_name FROM field_maintenance_rules r
  WHERE r.workspace_id=j.workspace_id AND r.project_id=j.project_id
    AND r.last_job_id=j.id AND r.active=1 ORDER BY r.id DESC LIMIT 1)`;

async function loadPublicPageData() {
  const projectId = BEATTYVILLE_FACILITY.project_id;
  const proj = await one('SELECT workspace_id FROM projects WHERE id=? AND workspace_id > 0', [projectId]);
  if (!proj) return null;
  const ws = proj.workspace_id;

  const jobRows = await q(
    `SELECT j.id, j.job_code, j.status, j.description, j.date_received, j.updated_at, c.name AS customer_name,
       ${volunteerForJob} AS assigned_volunteer
     FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
     WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL
     ORDER BY j.id`,
    [ws, projectId]
  );

  // Latest estimate per job (same "latest first" order the estimates list uses).
  const estRows = await q(
    `SELECT id, job_id, name, totals, updated_at FROM field_estimates
     WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL
     ORDER BY updated_at DESC, id DESC`,
    [ws, projectId]
  );
  const estByJob = new Map();
  for (const r of estRows) if (!estByJob.has(r.job_id)) estByJob.set(r.job_id, r);

  const itemsByEst = new Map();
  const estIds = [...estByJob.values()].map((r) => r.id);
  if (estIds.length) {
    const itemRows = await q(
      `SELECT estimate_id, data, totals FROM field_estimate_items
       WHERE workspace_id=? AND project_id=? AND estimate_id IN (${estIds.map(() => '?').join(',')})
       ORDER BY sort_order, id`,
      [ws, projectId, ...estIds]
    );
    for (const r of itemRows) {
      const data = parseJsonCol(r.data) || {};
      const totals = parseJsonCol(r.totals) || {};
      const unitPrice = ['unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents', 'unit_market_cents']
        .reduce((s, k) => s + (Number(data[k]) || 0), 0);
      if (!itemsByEst.has(r.estimate_id)) itemsByEst.set(r.estimate_id, []);
      itemsByEst.get(r.estimate_id).push({
        description: data.description || '',
        quantity: Number.isFinite(Number(data.quantity)) ? Number(data.quantity) : null,
        unit: data.unit || '',
        unit_price_cents: unitPrice,
        line_total_cents: Number.isInteger(totals.rcv_cents) ? totals.rcv_cents : null,
      });
    }
  }
  const estimatesByJob = new Map();
  for (const [jobId, r] of estByJob) {
    const totals = parseJsonCol(r.totals) || {};
    estimatesByJob.set(jobId, {
      name: r.name || '',
      rcv_cents: Number.isInteger(totals.rcv_cents) ? totals.rcv_cents : null,
      items: itemsByEst.get(r.id) || [],
    });
  }

  // Gallery: only photos with a stored preview served through /photo/:id.
  const photoRows = await q(
    `SELECT id, job_id, stage, caption FROM field_photos
     WHERE workspace_id=? AND project_id=? AND job_id IS NOT NULL AND deleted_at IS NULL
       AND kind='photo' AND (thumb IS NOT NULL OR annotated_thumb IS NOT NULL)
     ORDER BY taken_at IS NULL, taken_at, id`,
    [ws, projectId]
  );
  const photosByJob = new Map();
  for (const p of photoRows) {
    if (!photosByJob.has(p.job_id)) photosByJob.set(p.job_id, []);
    photosByJob.get(p.job_id).push({ id: p.id, stage: p.stage || 'other', caption: p.caption || '' });
  }
  for (const row of jobRows) row.photos = photosByJob.get(row.id) || [];

  const jobs = buildPublicJobsFromBoard({ boardJobs: jobRows, estimatesByJob, programByJobId: PROGRAM_BY_JOB_ID });

  let inventory = [];
  try {
    const assetRows = await q(
      `SELECT name, category, location, make, model FROM field_facility_assets
       WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY category, name`,
      [ws, projectId]
    );
    inventory = assetRows.map((a) => ({ name: a.name, category: a.category || '', location: a.location || '', make: a.make || '', model: a.model || '' }));
  } catch { inventory = []; }

  let updated = null;
  for (const r of [...jobRows, ...estRows]) {
    const d = r.updated_at ? new Date(r.updated_at) : null;
    if (d && !Number.isNaN(d.getTime()) && (!updated || d > updated)) updated = d;
  }

  return { jobs, inventory, updatedLabel: updated ? formatFacilityDate(updated) : null };
}

// Match the HTML gallery and PDF. Load only the requested previews, never
// originals. The file MIME describes the original, which can be HEIC even
// when the preview is JPEG. Strip metadata from older uploads on read.
async function galleryPreviews({ photoIds, jobId, role, volunteerName }) {
  const ids = photoIds.filter(id => /^[1-9]\d{0,18}$/.test(String(id))).slice(0, 12);
  const viewer = String(volunteerName || '').trim().toLowerCase();
  if (!ids.length || (role !== 'elder' && !(role === 'volunteer' && viewer))) return [];
  const rows = await q(
    `SELECT p.thumb, p.annotated_thumb, p.caption, ${volunteerForJob} AS assigned_volunteer
       FROM field_photos p
       JOIN projects pr ON pr.id=p.project_id AND pr.workspace_id=p.workspace_id
       JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id
      WHERE p.project_id=? AND p.workspace_id>0 AND p.id IN (?) AND p.kind='photo'
        AND p.deleted_at IS NULL AND j.deleted_at IS NULL AND j.archived_at IS NULL
        ${jobId ? 'AND j.id=?' : ''}
      ORDER BY p.taken_at IS NULL, p.taken_at, p.id`,
    [BEATTYVILLE_FACILITY.project_id, ids, ...(jobId ? [jobId] : [])]
  );
  const previews = [];
  for (const row of rows) {
    if (role !== 'elder' && String(row.assigned_volunteer || '').trim().toLowerCase() !== viewer) continue;
    for (const thumb of [row.annotated_thumb, row.thumb]) {
      const bytes = thumb && stripMetadata(thumb);
      if (!bytes) continue;
      const mime = bytes[0] === 0xff ? 'image/jpeg' : bytes[0] === 0x89 ? 'image/png'
        : bytes[0] === 0x47 ? 'image/gif' : 'image/webp';
      // The PDF library accepts only JPEG and PNG. Prefer a compatible
      // unannotated image over silently dropping the entire photo.
      if (jobId && !['image/jpeg', 'image/png'].includes(mime)) continue;
      previews.push({ bytes, mime, caption: role === 'elder' ? row.caption || '' : '' });
      break;
    }
  }
  return previews;
}

async function facilityPageKeys(slug) {
  try {
    const page = await one('SELECT elder_key_hash, volunteer_key_hash FROM field_facility_pages WHERE slug=? AND project_id=?', [slug, BEATTYVILLE_FACILITY.project_id]);
    return { elder: page?.elder_key_hash || null, volunteer: page?.volunteer_key_hash || null };
  } catch { return { elder: null, volunteer: null }; } // elder/volunteer login stays closed on any read failure
}

export function installBeattyvilleHostRouting(app) {
  app.addHook('onRequest', async (req, reply) => {
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (host !== HOST) return undefined;
    const u = new URL(req.url, 'http://x');
    const slug = slugFromFacilityHost(host) || 'beattyville';

    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/hall-photo') {
      try {
        return reply.type('image/jpeg').header('Cache-Control', 'public, max-age=86400').send(await hallPhoto());
      } catch { return reply.code(404).send('Not found'); }
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/logout') {
      return reply
        .header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`)
        .code(303).header('Location', '/').send('');
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/login') {
      const role = u.searchParams.get('role') === 'elder' ? 'elder' : 'volunteer';
      const pin = String(u.searchParams.get('pin') || '');
      const name = String(u.searchParams.get('name') || '').trim().slice(0, 80);
      const keys = await facilityPageKeys(slug);
      if (!keyMatches(role === 'elder' ? keys.elder : keys.volunteer, pin)) {
        return reply.code(303).header('Location', '/?error=1').send('');
      }
      const token = signSessionToken({ role, name: role === 'volunteer' ? name : '' }, config.sessionSecret);
      return reply
        .header('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`)
        .code(303).header('Location', '/').send('');
    }

    if (BETA_OPEN_ACCESS && (req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/enter') {
      const role = u.searchParams.get('role') === 'elder' ? 'elder' : 'volunteer';
      const name = String(u.searchParams.get('name') || '').trim().slice(0, 80);
      const token = signSessionToken({ role, name: role === 'volunteer' ? name : '' }, config.sessionSecret);
      return reply
        .header('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`)
        .code(303).header('Location', '/').send('');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return undefined;
    const photoMatch = u.pathname.match(/^\/photo\/(\d+)$/);
    if (u.pathname === '/pdf' || photoMatch) {
      const session = verifySessionToken(parseCookies(req.headers.cookie)[SESSION_COOKIE], config.sessionSecret);
      const keyParam = u.searchParams.get('key') || '';
      let pdfRole = session?.role || null;
      if (keyParam) {
        const keys = await facilityPageKeys(slug);
        if (resolveKeyRole(keyParam, keys.elder) === 'elder') pdfRole = 'elder';
      }
      const volunteerName = session?.name || u.searchParams.get('name') || null;
      reply.header('Cache-Control', 'private, no-store');
      if (photoMatch) {
        const [preview] = await galleryPreviews({ photoIds: [photoMatch[1]], role: pdfRole, volunteerName });
        if (!preview) return reply.code(404).send('Not found');
        return reply.type(preview.mime).header('X-Content-Type-Options', 'nosniff').send(preview.bytes);
      }
      if (!pdfRole) return reply.code(303).header('Location', '/').send('');
      let data = null;
      try { data = await loadPublicPageData(); } catch { data = null; }
      if (!data) return reply.code(503).send('The project list is temporarily unavailable.');
      const vm = buildTwoKeyPublicView({
        keyRole: pdfRole,
        volunteerName,
        jobs: data.jobs,
        inventory: data.inventory || [],
        history: [],
      });
      const cardCode = u.searchParams.get('card');
      const jobId = u.searchParams.get('job');
      try {
        if (cardCode) {
          const card = vm.cards.find((c) => c.card_code === cardCode);
          if (!card) return reply.code(404).send('Not found');
          const buf = await docPdf(buildCardPdfDoc(card));
          return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="task-card-${card.card_code}.pdf"`).send(buf);
        }
        if (jobId) {
          const detail = buildJobDetailView({ vm, jobId });
          if (!detail) return reply.code(404).send('Not found');
          let photos = [];
          try {
            photos = await galleryPreviews({
              jobId: detail.job.id, photoIds: detail.photos.map(p => p.id), role: pdfRole, volunteerName,
            });
          } catch (err) {
            req.log.warn({ code: err.code }, 'Could not load facility PDF previews');
          }
          const buf = await docPdf(buildJobPdfDoc(detail, new Date().toISOString(), photos));
          const fname = `project-${detail.job.job_code || detail.job.id}.pdf`.replace(/[^a-zA-Z0-9._-]/g, '-');
          return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${fname}"`).send(buf);
        }
      } catch (err) {
        console.error('beattyville facility pdf failed:', String(err?.message || err).slice(0, 200));
        return reply.code(500).send('PDF could not be generated.');
      }
      return reply.code(400).send('Missing job or card.');
    }

    if (u.pathname !== '/' && u.pathname !== '') return reply.code(404).send('Not found');

    const keyParam = u.searchParams.get('key') || '';
    const session = verifySessionToken(parseCookies(req.headers.cookie)[SESSION_COOKIE], config.sessionSecret);
    let keyRole = null;
    let authVia = null;
    if (keyParam) {
      const keys = await facilityPageKeys(slug);
      if (resolveKeyRole(keyParam, keys.elder) === 'elder') { keyRole = 'elder'; authVia = 'key'; }
    }
    if (!keyRole && session) { keyRole = session.role; authVia = 'cookie'; }
    if (!keyRole) {
      if (BETA_OPEN_ACCESS) {
        return reply.view('facility/beattyville-enter.ejs', {
          facilityName: 'Sample Community Facility',
          address: PROGRAM_FACILITY.address || '100 Facility Way, Sampletown, KY 40001',
        });
      }
      return reply.view('facility/beattyville-login.ejs', {
        error: u.searchParams.get('error') === '1' || Boolean(keyParam),
        facilityName: 'Sample Community Facility',
        address: PROGRAM_FACILITY.address || '100 Facility Way, Sampletown, KY 40001',
      });
    }
    const volunteerName = (authVia === 'cookie' && session?.name) || u.searchParams.get('name') || null;
    const accessParams = keyRole === 'elder' && authVia === 'key' ? { key: keyParam } : volunteerName ? { name: volunteerName } : {};
    const linkQs = new URLSearchParams(accessParams).toString();

    let data = null;
    try {
      data = await loadPublicPageData();
    } catch (err) {
      console.error('beattyville facility page: board read failed:', String(err?.message || err).slice(0, 200));
    }
    const jobs = data?.jobs || [];
    const history = jobs
      .filter((j) => classifyJobStatus(j.status) === 'history')
      .map((j) => ({ date: j.requested_on, title: j.title, status: j.status }));
    const vm = buildTwoKeyPublicView({
      keyRole,
      volunteerName,
      jobs,
      inventory: data?.inventory || [],
      history,
    });

    const jobParam = u.searchParams.get('job');
    if (jobParam) {
      const detail = buildJobDetailView({ vm, jobId: jobParam });
      if (detail) return reply.view('facility/beattyville-public-detail.ejs', { vm, detail, linkQs, contact: CONTACT, authVia });
    }

    const query = (u.searchParams.get('q') || '').trim();
    const visible = query
      ? vm.jobs.filter((j) => j.title.toLowerCase().includes(query.toLowerCase()))
      : vm.jobs;
    const groups = { open: [], current: [], history: [] };
    for (const j of visible) groups[classifyJobStatus(j.status)].push(j);

    // Section views (owner redesign Dec 9, 2026): the nav switches real views via
    // ?view= instead of anchor-scrolling one long page. Search results land on the
    // projects view. History/Inventory fall back to home when the role can't see them.
    let view = String(u.searchParams.get('view') || 'home');
    if (!['home', 'projects', 'cards', 'history', 'inventory', 'calendar'].includes(view)) view = 'home';
    if (query) view = 'projects';
    if (view === 'history' && !vm.show_history) view = 'home';
    if (view === 'inventory' && !vm.show_inventory) view = 'home';

    // Calendar view (owner order Dec 9, 2026): task cards plot on their scheduled
    // due dates (recurring cards project forward by frequency) and projects plot on
    // their build start date once scheduled. Volunteers see only their own entries.
    let cal = null;
    if (view === 'calendar') {
      const now = new Date();
      let year = now.getUTCFullYear();
      let month = now.getUTCMonth(); // 0-based
      const mParam = String(u.searchParams.get('month') || '');
      const mm = mParam.match(/^(\d{4})-(\d{2})$/);
      if (mm) { year = Number(mm[1]); month = Math.min(11, Math.max(0, Number(mm[2]) - 1)); }
      const first = new Date(Date.UTC(year, month, 1));
      const gridStart = new Date(first); gridStart.setUTCDate(1 - first.getUTCDay());
      const last = new Date(Date.UTC(year, month + 1, 0));
      const gridEnd = new Date(last); gridEnd.setUTCDate(last.getUTCDate() + (6 - last.getUTCDay()));
      const iso = (d) => d.toISOString().slice(0, 10);
      let entries = [];
      try {
        const proj = await one('SELECT workspace_id FROM projects WHERE id=? AND workspace_id > 0', [BEATTYVILLE_FACILITY.project_id]);
        if (proj) entries = await facilityCalendarData({ workspaceId: proj.workspace_id, projectId: BEATTYVILLE_FACILITY.project_id }, iso(gridStart), iso(gridEnd));
      } catch (err) {
        console.error('beattyville calendar: read failed:', String(err?.message || err).slice(0, 200));
      }
      if (keyRole === 'volunteer') {
        const target = String(volunteerName || '').trim().toLowerCase();
        entries = target
          ? entries.filter((e) => (e.kind === 'card' ? String(e.assignee || '').trim().toLowerCase() === target : (e.assignees || []).some((n) => String(n).trim().toLowerCase() === target)))
          : [];
      }
      const byDate = new Map();
      for (const e of entries) { if (!byDate.has(e.date)) byDate.set(e.date, []); byDate.get(e.date).push(e); }
      const weeks = [];
      const todayIso = iso(now);
      for (let d = new Date(gridStart); d <= gridEnd; d.setUTCDate(d.getUTCDate() + 1)) {
        if (d.getUTCDay() === 0 || weeks.length === 0 && d.getTime() === gridStart.getTime()) weeks.push([]);
        const dayIso = iso(d);
        weeks[weeks.length - 1].push({ day: d.getUTCDate(), iso: dayIso, inMonth: d.getUTCMonth() === month, today: dayIso === todayIso, entries: byDate.get(dayIso) || [] });
      }
      const prev = new Date(Date.UTC(year, month - 1, 1));
      const next = new Date(Date.UTC(year, month + 1, 1));
      const ym = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      cal = {
        label: first.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
        weeks,
        prevMonth: ym(prev),
        nextMonth: ym(next),
        entryCount: entries.length,
      };
    }

    return reply.view('facility/beattyville-public.ejs', {
      vm,
      groups,
      view,
      cal,
      updatedLabel: data?.updatedLabel || null,
      query,
      dataAvailable: Boolean(data),
      linkQs,
      accessParams,
      volunteerName,
      contact: CONTACT,
      authVia,
    });
  });
}

// Ported from PR #774 (Dec 9 reconciliation): parse "<slug>" out of a facility host
// ("facility.example.com" -> "beattyville"); null for the apex/www/other hosts.
export function slugFromFacilityHost(hostHeader) {
  const host = String(hostHeader || '').trim().toLowerCase().split(':')[0];
  const m = host.match(/^([a-z0-9][a-z0-9-]{2,59})\.verticalagent\.app$/);
  if (!m || m[1] === 'www') return null;
  return m[1];
}
