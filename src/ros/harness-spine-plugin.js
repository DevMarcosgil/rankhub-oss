import { harnessPage, ownerPageScope } from './harness-page.js';
// G-09 surfaces (flag HARNESS_SPINE, default off — nothing mounts while off):
//   ROS:     GET /ros/spine/job-context?project=N&job=ID — the one-context page for a job.
//   Classic: GET /harness/spine?project=N&job=ID — the same assembled context, Classic shell.
// Both are owner-session surfaces scoped workspace+project; the context comes only from
// src/harness/event-spine.js's assembleContext, so another workspace's stream is never
// reachable. This is the human view of the same context the agents and Flows nodes read.
import { config } from '../config.js';
import { assembleContext } from '../harness/event-spine.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderSpineContextPanel(context) {
  const stateRows = Object.entries(context.state || {}).map(([k, v]) => `<tr><td data-field="Key">${esc(k)}</td><td data-field="Value">${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`).join('');
  const rows = (context.events || []).map((e) => `<tr><td data-field="When">${esc(e.created_at)}</td><td data-field="Event">${esc(e.event_type)}</td><td data-field="Actor">${esc(e.actor?.kind || e.actor?.source || '')}</td><td data-field="Summary">${esc(summarize(e))}</td><td data-field="Chain">${e.worklog_sequence_no != null ? `#${e.worklog_sequence_no}` : '—'}</td></tr>`).join('');
  const anchor = context.chain_anchor
    ? `<p>Work-log chain anchor: ${context.chain_anchor.anchored_events} anchored event(s), last sequence #${context.chain_anchor.last_sequence_no}.</p>`
    : '<p>Work-log chain anchor: none (HARNESS_WORKLOG off or unanchored).</p>';
  return `<section class="spine-context-panel"><h2>One context — ${esc(context.stream_key)}</h2>
<p>Every surface of this job — voice intake, the board, dispatch, estimates, invoices, flows and agents — on ONE event log (G-09 event spine). ${context.event_count} event(s)${context.first_at ? `, ${esc(context.first_at)} → ${esc(context.last_at)}` : ''}. Actors: ${esc((context.actors || []).join(', ') || 'none yet')}.</p>
${anchor}
<h3>Current state (folded from the events)</h3>
<table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody>${stateRows || '<tr><td colspan="2">No state yet.</td></tr>'}</tbody></table>
<h3>Timeline</h3>
<table><thead><tr><th>When</th><th>Event</th><th>Actor</th><th>Summary</th><th>Chain</th></tr></thead><tbody>${rows || '<tr><td colspan="5">No spine events for this job yet. Events land while HARNESS_SPINE is on and the job moves through intake, the board, estimating and invoicing.</td></tr>'}</tbody></table>
</section>`;
}

function summarize(e) {
  const p = e.payload || {};
  if (e.event_type === 'job.moved') return `${p.from || '(blank)'} → ${p.to || ''}`;
  if (e.event_type === 'job.created') return `Job ${p.job_code || p.job_id || ''} created${p.status ? ` in ${p.status}` : ''}`;
  if (e.event_type === 'estimate.created') return `Estimate #${p.estimate_id || ''} (${p.name || ''}) started`;
  if (e.event_type === 'invoice.created') return `Invoice ${p.invoice_no || ''} for $${((p.amount_cents || 0) / 100).toFixed(2)}`;
  if (e.event_type === 'invoice.paid') return `Paid $${((p.paid_cents || 0) / 100).toFixed(2)}`;
  if (e.event_type === 'invoice.unpaid') return 'Marked unpaid';
  return p.note ? String(p.note) : '';
}

export function registerHarnessSpineRosRoutes(app) {
  app.get('/ros/spine/job-context', async (req, reply) => {
    if (!config.harness?.spine) return reply.code(404).send({ error: 'not_found' });
    const workspaceId = req.packScope?.workspaceId; const projectId = req.packScope?.projectId;
    if (!workspaceId || !projectId) return reply.code(404).send({ error: 'project_not_found' });
    const jobId = Number(req.query?.job || req.query?.job_id || 0) || null;
    if (!jobId && !req.query?.stream_key) return reply.code(400).send({ error: 'job_required' });
    const context = await assembleContext(workspaceId, { projectId, jobId, streamKey: req.query?.stream_key || null });
    return reply.type('text/html').send(harnessPage(projectId, 'Job context — event spine', renderSpineContextPanel(context), { ros: true }));
  });
}

export function registerHarnessSpineClassicRoutes(app) {
  app.get('/harness/spine', async (req, reply) => {
    if (!config.harness?.spine) return reply.code(404).send({ error: 'not_found' });
    const scope = await ownerPageScope(req, config.harness.spine);
    if (!scope) return reply.code(404).send({ error: 'project_not_found' });
    const { workspaceId, projectId } = scope;
    const jobId = Number(req.query?.job || req.query?.job_id || 0) || null;
    if (!jobId && !req.query?.stream_key) return reply.code(400).send({ error: 'job_required' });
    const context = await assembleContext(workspaceId, { projectId, jobId, streamKey: req.query?.stream_key || null });
    return reply.type('text/html').send(harnessPage(projectId, 'Job context — event spine', renderSpineContextPanel(context)));
  });
}
