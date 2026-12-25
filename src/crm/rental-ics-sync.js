// Batch R2 D-A2-098: a rental listing's blocked nights can also come from a calendar address (an https .ics link, the way the
// paste/upload import of lane B works, but fetched on a schedule). The fetch goes through the same network guard as every other
// outbound read in the app (https only, no private addresses, no redirects, a size cap and a timeout), and the parsed file runs
// through the very same import routine as a pasted file, so a fetched calendar and a pasted one move blocks identically.
// Read and run only while CRM_RENTAL_ICS_SYNC is on; a listing with no address is never fetched. A failed fetch is written on the
// listing (ics_last_error) and never retried inside the same pass; the next scheduled pass tries again.
import dns from 'node:dns';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { q } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { config } from '../config.js';
import { tx, activity } from './store.js';
import { guardedLookup, guardedConnect } from '../engines/broken-links-guard.js';
import * as ICS from './rental-ics.js';
import { applyIcsImport, icsSyncOn } from './rentals.js';

export const ICS_SYNC_JOB = 'crm_rental_ics_sync';
export const ICS_MAX_BYTES = 512 * 1024;
const SYNC_HOURS = 3;

let agent = null;
let fetchImpl = null;
export function setIcsFetch(fn) { fetchImpl = fn || null; }
function dispatcher() {
  if (!agent) agent = new Agent({ connect: guardedConnect(buildConnector({ timeout: 8000, lookup: guardedLookup({ allowLoopback: false, lookup: dns.lookup }) }), { allowLoopback: false }), headersTimeout: 8000, bodyTimeout: 8000, maxRedirections: 0 });
  return agent;
}
// The calendar file behind an https address, as text. Refuses anything that is not a small calendar file on a public host.
export async function fetchIcsText(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/\S{1,490}$/.test(url)) throw new Error('The calendar address must be an https link');
  if (fetchImpl) { const r = await fetchImpl(url); const t = typeof r === 'string' ? r : (typeof r?.text === 'function' ? await r.text() : String(r?.text ?? '')); return t.slice(0, ICS_MAX_BYTES); }
  const res = await undiciFetch(url, { dispatcher: dispatcher(), redirect: 'error', signal: AbortSignal.timeout(10000), headers: { accept: 'text/calendar, text/plain', 'user-agent': 'RankHub-rental-calendar-sync' } });
  if (!res.ok) throw new Error(`That address answered ${res.status}`);
  if (Number(res.headers.get('content-length') || 0) > ICS_MAX_BYTES) throw new Error('That calendar file is too large (512 KB)');
  const chunks = []; let n = 0;
  for await (const ch of res.body ?? []) { n += ch.length; if (n > ICS_MAX_BYTES) { res.body.cancel?.().catch(() => {}); throw new Error('That calendar file is too large (512 KB)'); } chunks.push(ch); }
  return Buffer.concat(chunks).toString('utf8');
}
// One listing: fetch, parse, import, and stamp the outcome on the listing either way.
export async function syncListingIcs(workspaceId, listingId) {
  if (!icsSyncOn()) return { skipped: 'off' };
  const l = await q('SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND ics_url<>\'\' LIMIT 1', [Number(listingId), Number(workspaceId)]).then((r) => r[0]);
  if (!l) return { skipped: 'no listing or no calendar address' };
  const scope = { workspaceId: Number(l.workspace_id), projectId: Number(l.project_id), userId: null };
  try {
    const text = await fetchIcsText(l.ics_url);
    const parsed = ICS.parseIcs(text);
    const out = await tx(async (db) => {
      const locked = await db.get('SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [l.id, scope.workspaceId, scope.projectId]);
      if (!locked) return null;
      const r = await applyIcsImport(db, scope, locked, parsed);
      await db.run("UPDATE crm_rental_listings SET ics_last_sync_at=CURRENT_TIMESTAMP(3), ics_last_error='' WHERE id=? AND workspace_id=? AND project_id=?", [l.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'rental.ics_synced', l.id, `${l.name}: ${r.added} added, ${r.updated} moved, ${r.conflicts.length} over booked stays`);
      return r;
    });
    return out || { skipped: 'listing gone' };
  } catch (e) {
    const msg = String(e?.message || 'fetch failed').slice(0, 280);
    await q('UPDATE crm_rental_listings SET ics_last_sync_at=CURRENT_TIMESTAMP(3), ics_last_error=? WHERE id=? AND workspace_id=?', [msg, l.id, scope.workspaceId]).catch(() => {});
    return { error: msg };
  }
}
registerJob(ICS_SYNC_JOB, async (job) => ({ done: true, result: await syncListingIcs(job.workspace_id, job.payload.listingId) }));
// One deduped job per listing with a calendar address, per 3-hour slot, only when the listing was not synced inside the window.
export async function ensureRentalIcsJobs({ now = Date.now() } = {}) {
  if (!icsSyncOn()) return 0;
  const rows = await q("SELECT id, workspace_id, ics_last_sync_at FROM crm_rental_listings WHERE workspace_id > 0 AND ics_url<>'' LIMIT 500").catch(() => []);
  let queued = 0;
  for (const r of rows) {
    const last = r.ics_last_sync_at ? new Date(r.ics_last_sync_at).getTime() : 0;
    if (last && now - last < SYNC_HOURS * 3600000) continue;
    await enqueue(ICS_SYNC_JOB, { listingId: Number(r.id), slot: Math.floor(now / (SYNC_HOURS * 3600000)) }, { workspaceId: Number(r.workspace_id), dedupe: true });
    queued++;
  }
  return queued;
}
