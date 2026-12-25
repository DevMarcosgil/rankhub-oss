// src/tools/pm-photos.js — Property Management > Listings > Listing photos (/pm/listing-photos, 2026-11-01). The screen for
// the lux-photo API (jarvis projects/lux-photo/app): listings, the photo grid with the live edit queue, the before/after
// review with approve, and delivery. RankHub stores nothing about these photos; every read and write is one lux-photo call
// made with the admin key on the server (src/realty/lux-client.js). Images, the upload, the queue poll and the zip go
// through src/routes/pm-photos.js, so the browser never sees the lux-photo host or key.
// Who: the PM app gate (src/app.js toolPage) first, then src/realty/lux-photos.js accessProblem (owner workspace, owner or
// admin). Not configured = a "needs" state that says so, never an error. RankHub never changes `disclose` on its own: the
// edit form sends what it showed beside what was chosen, and the PATCH carries disclose only when the person changed it.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { createLuxClient, luxSettings, LuxError, NOT_CONNECTED } from '../realty/lux-client.js';
import {
  LOOKS, LOOK_LABELS, SETS, LUX_CAPS, LUX_ACCEPT, LUX_EXTENSIONS, validId, chipsFor, queueView, decodeNotice, createBody, patchBody,
  accessProblem, pageUrl, PAGE,
} from '../realty/lux-photos.js';

const src = () => ({ name: 'Photo service (lux-photo on the company server)', fetchedAt: new Date().toISOString(), cost: 0 });
const SAVED = {
  create: 'Listing added. Drop its photos below.', edit: 'Listing saved.', nochange: 'Nothing changed.',
  approve: 'Approved. This version goes into the delivery sets.', unapprove: 'Approval removed. This photo stays out of delivery until you approve a version.',
};
const QA_WORD = { PASS: 'Passed', REVIEW: 'Needs a look', FAIL: 'Failed' };
const fileUrl = (pid, vid, kind) => `${PAGE}/file/${encodeURIComponent(pid)}/${encodeURIComponent(vid)}/${kind}`;

function notConnected() {
  return {
    state: 'needs', message: `${NOT_CONNECTED} The photo editor runs as its own service on the company server; RankHub shows it once it can reach it.`,
    needs: { what: 'the photo service address and its admin key', envVar: 'LUX_API_URL, LUX_ADMIN_TOKEN or LUX_API_KEY', how: 'Marcos adds the photos DNS record and both settings (docs/project/PENDING-MARCOS.md, Listing photos).' },
    source: src(),
  };
}
function failed(e, back) {
  return {
    state: 'error', statusCode: e.code === 'not_found' ? 404 : e.code === 'invalid' ? 400 : 502, message: e.message,
    actions: back ? [{ label: 'Back', href: back }] : [], source: src(),
  };
}
const head = (title, actions = []) => ({ title, tabs: [], actions });

registerTool('pm/listing-photos', async (ctx) => {
  const auth = ctx.req.auth;
  const problem = accessProblem({ plan: ctx.workspace?.plan, isAdmin: can(auth, 'admin'), hasPm: true /* toolPage answered a workspace without pm already */ });
  if (problem) return { state: 'empty', statusCode: problem.status, message: problem.message, source: src() };
  const settings = luxSettings();
  if (!settings) return notConnected();
  const lux = createLuxClient(settings);
  const q = ctx.req.query || {};
  const project = ctx.project?.id;
  const url = (p = {}) => pageUrl({ project, ...p });

  // ---------- writes (POST + action), each answered with a redirect ----------
  if (ctx.req.method === 'POST' && q.action) {
    try {
      if (q.action === 'create') {
        const made = await lux.createListing(createBody(q));
        return { redirect: url({ listing: validId(made?.id) ? made.id : undefined, saved: 'create' }) };
      }
      if (q.action === 'edit' && validId(q.listing)) {
        const body = patchBody(q);
        if (!Object.keys(body).length) return { redirect: url({ listing: q.listing, saved: 'nochange' }) };
        await lux.patchListing(q.listing, body);
        return { redirect: url({ listing: q.listing, saved: 'edit' }) };
      }
      if (q.action === 'approve' && validId(q.photo) && validId(q.version)) {
        await lux.approve(q.photo, q.version);
        return { redirect: url({ photo: q.photo, v: q.version, saved: 'approve' }) };
      }
      if (q.action === 'unapprove' && validId(q.photo)) {
        await lux.unapprove(q.photo);
        return { redirect: url({ photo: q.photo, v: validId(q.version) ? q.version : undefined, saved: 'unapprove' }) };
      }
      return { state: 'error', statusCode: 400, message: 'Unknown action.', source: src() };
    } catch (e) {
      if (e instanceof LuxError) return failed(e, url(validId(q.photo) ? { photo: q.photo } : validId(q.listing) ? { listing: q.listing } : {}));
      if (e.crm) return { state: 'error', statusCode: e.statusCode || 400, message: e.message, actions: [{ label: 'Back', href: url(validId(q.listing) ? { listing: q.listing } : {}) }], source: src() };
      throw e;
    }
  }
  const flash = SAVED[q.saved] || null;

  try {
    // ---------- one photo: before/after, QA, versions, approve ----------
    if (q.photo != null) {
      if (!validId(q.photo)) return failed(new LuxError('not_found', 'That listing or photo is not on the photo service.'), url());
      const p = await lux.photo(q.photo);
      const versions = Array.isArray(p.versions) ? p.versions : [];
      const sel = versions.find((v) => v.id === q.v) || versions[0] || null;
      return {
        state: 'ok', view: 'pm-photos', flash, source: src(),
        head: head(String(p.filename || 'Photo'), [{ label: 'Back to the listing', href: url({ listing: p.listing_id }) }]),
        extra: {
          mode: 'photo', project, listingUrl: url({ listing: p.listing_id }),
          photo: { id: p.id, filename: String(p.filename || ''), width: p.width, height: p.height, look: LOOK_LABELS[p.look] || p.look || '', approvedId: p.approved_version_id || null, originalUrl: `${PAGE}/original/${encodeURIComponent(p.id)}` },
          selected: sel && {
            id: sel.id, n: sel.n, qa: QA_WORD[sel.qa_status] || sel.qa_status || 'Not checked', chips: chipsFor(sel), disclosureRequired: !!sel.disclosure_required, gateFailed: sel.gate_rc != null && Number(sel.gate_rc) !== 0,
            before: fileUrl(p.id, sel.id, 'before'), after: fileUrl(p.id, sel.id, 'mls'), report: fileUrl(p.id, sel.id, 'report'),
            approved: p.approved_version_id === sel.id,
          },
          versions: versions.map((v) => ({ id: v.id, n: v.n, qa: QA_WORD[v.qa_status] || v.qa_status || '', approved: p.approved_version_id === v.id, current: sel && sel.id === v.id, href: url({ photo: p.id, v: v.id }) })),
        },
      };
    }

    // ---------- one listing ----------
    if (q.listing != null) {
      if (!validId(q.listing)) return failed(new LuxError('not_found', 'That listing or photo is not on the photo service.'), url());
      const lid = q.listing;
      if (q.view === 'deliver') {
        const l = await lux.listing(lid);
        const photos = Array.isArray(l.photos) ? l.photos : [];
        const notice = decodeNotice(q.notice);
        return {
          state: 'ok', view: 'pm-photos', source: src(),
          head: head(`Deliver: ${l.address || 'no address yet'}`, [{ label: 'Back to the listing', href: url({ listing: lid }) }]),
          extra: {
            mode: 'deliver', project, listingId: lid, address: String(l.address || ''), disclose: !!l.disclose,
            total: photos.length, approved: photos.filter((x) => x.approved_version_id).length, notice, noticeSet: SETS[q.set] ? q.set : null,
            sets: Object.entries(SETS).map(([key, s]) => ({ key, ...s, href: `${PAGE}/deliver/${encodeURIComponent(lid)}/${key}${project ? `?project=${project}` : ''}` })),
          },
        };
      }
      const [l, rawQueue] = await Promise.all([lux.listing(lid), lux.queue(lid)]);
      const photos = Array.isArray(l.photos) ? l.photos : [];
      return {
        state: 'ok', view: 'pm-photos', flash, source: src(),
        head: head(String(l.address || 'Listing with no address yet'), [{ label: 'All listings', href: url() }, { label: 'Deliver', href: url({ listing: lid, view: 'deliver' }), primary: true }]),
        kpis: [{ label: 'Photos', value: photos.length }, { label: 'Approved', value: photos.filter((x) => x.approved_version_id).length }, { label: 'Look', value: LOOK_LABELS[l.look] || l.look || '' }],
        extra: {
          mode: 'listing', project, listingId: lid, address: String(l.address || ''), look: l.look, disclose: !!l.disclose, looks: LOOKS.map((k) => ({ key: k, label: LOOK_LABELS[k] })),
          queue: queueView(rawQueue), queueUrl: `${PAGE}/queue/${encodeURIComponent(lid)}`, uploadUrl: `${PAGE}/upload/${encodeURIComponent(lid)}`,
          caps: { ...LUX_CAPS, accept: LUX_ACCEPT, extensions: LUX_EXTENSIONS },
          photos: photos.map((x) => ({ id: x.id, filename: String(x.filename || ''), thumb: x.latest_version_id ? fileUrl(x.id, x.latest_version_id, 'web') : null, approved: !!x.approved_version_id, qa: QA_WORD[x.qa_status] || x.qa_status || '', href: url({ photo: x.id }) })),
        },
      };
    }

    // ---------- every listing ----------
    const rows = await lux.listings();
    const list = Array.isArray(rows) ? rows : [];
    return {
      state: 'ok', view: 'pm-photos', flash, source: src(),
      head: head('Listing photos'),
      extra: {
        mode: 'list', project, looks: LOOKS.map((k) => ({ key: k, label: LOOK_LABELS[k] })),
        listings: list.map((l) => ({ id: l.id, address: String(l.address || ''), look: LOOK_LABELS[l.look] || l.look || '', disclose: !!l.disclose, photos: Number(l.photo_count) || 0, created: l.created_at || null, href: url({ listing: l.id }) })),
      },
    };
  } catch (e) {
    if (e instanceof LuxError) return failed(e, q.photo || q.listing ? url() : null);
    throw e;
  }
}, { cost: 'local' });
