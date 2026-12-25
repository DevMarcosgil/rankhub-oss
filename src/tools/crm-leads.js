// CRM > Lead Tracking (Lead Tracking + Attribution, migration 530): the measured-leads dashboard.
// Counts the lead_events register (src/leads/store.js) by source and by town over 7 / 30 / 90 days,
// lists the recent leads with their working status, and — for Acme Roofing — puts the
// measured count next to the pre-tracking baseline so the modeled estimate is visibly replaced by
// a count. Capture happens in the surfaces (estimator, booking pages, AI Receptionist) and only
// while CRM_LEAD_TRACKING=1; this page is a read plus status moves, and it says so when capture
// is off. Distinct from CRM > Attribution, which rolls up contact channels from form UTMs — this
// register counts captured leads themselves, with towns and a baseline.
import { registerTool } from './registry.js';
import { WINDOWS, countLeads, sourceLabel, townLabel, baselineFor, STATUSES, STATUS_LABELS } from '../leads/tracking.js';
import * as store from '../leads/store.js';
import * as leadPool from '../crm/lead-pool.js'; // KW Wave 2 F5: pool / claim / pause / routing (migration 935)

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '');

registerTool('crm/leads', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Lead Tracking counts one project\u2019s captured leads.' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id };
  const req = ctx.req || {};
  const query = req.query || {};
  let notice = null;

  // The one write: move a lead's working status (POST only, $0).
  if (req.method === 'POST' && query.action === 'status') {
    try {
      const row = await store.setLeadStatus(s, Number(query.lead), String(query.status || ''));
      notice = `Lead #${row.id}: ${STATUS_LABELS[row.status] || row.status}.`;
    } catch (e) { notice = e.message; }
  }

  // KW Wave 2 F5 writes (POST only, $0, nothing is sent): claim a pooled lead, toggle my
  // round-robin pause, or (owner/admin) change the routing settings.
  if (req.method === 'POST' && ['claim', 'pause', 'routing'].includes(String(query.action || ''))) {
    try {
      if (query.action === 'claim') {
        const r = await leadPool.claimLead(s, Number(query.pool));
        notice = `Lead claimed. Contact #${r.contact_id} is yours now.`;
      } else if (query.action === 'pause') {
        const r = await leadPool.setPaused(s, s.userId, String(query.paused) === '1');
        notice = r.paused ? 'You are paused: round-robin will skip you until you resume.' : 'You are back in the round-robin rotation.';
      } else {
        if (!['owner', 'admin'].includes(ctx.user?.role || '')) throw Object.assign(new Error('Only an owner or admin can change lead routing.'), { crm: true, statusCode: 403 });
        const saved = await leadPool.saveRoutingSettings(s, { mode: String(query.mode || ''), ...(query.sources !== undefined ? { sources: String(query.sources) } : {}) });
        notice = `Lead routing saved: mode ${saved.mode}.`;
      }
    } catch (e) { if (!e.crm) throw e; notice = e.message; }
  }

  const days = WINDOWS.includes(Number(ctx.input?.tab)) ? Number(ctx.input.tab) : 30;
  const rows = await store.leadsSince(s, 90).catch(() => []);
  const counts = countLeads(rows, days);
  const recent = await store.listLeads(s, 50).catch(() => []);
  const on = store.trackingOn();
  const baseline = baselineFor(ctx.project.domain);

  const tables = [
    {
      title: `Leads by source (last ${days} days)`,
      columns: [{ key: 'label', label: 'Source' }, { key: 'count', label: 'Leads', kind: 'int', align: 'right' }],
      rows: counts.bySource.map((r) => ({ label: sourceLabel(r.key), count: r.count })),
      note: counts.bySource.length ? undefined : 'No leads captured in this window yet.',
    },
    {
      title: `Leads by town (last ${days} days)`,
      columns: [{ key: 'label', label: 'Town' }, { key: 'count', label: 'Leads', kind: 'int', align: 'right' }],
      rows: counts.byTown.map((r) => ({ label: townLabel(r.key), count: r.count })),
      note: 'Towns come from the lead\u2019s own address (forms) or what the caller said (receptionist). "Other / not stated" is a lead whose text named no service-area town.',
    },
    {
      title: 'Recent leads',
      columns: [
        { key: 'when', label: 'When' },
        { key: 'contact', label: 'Contact' },
        { key: 'sourceLabel', label: 'Source' },
        { key: 'detail', label: 'Detail' },
        { key: 'townLabel', label: 'Town' },
        { key: 'channel', label: 'Channel' },
        { key: 'statusLabel', label: 'Status', kind: 'chip' },
        { key: 'actions', label: '', kind: 'actions' },
      ],
      rows: recent.map((l) => ({
        when: fmtDate(l.created_at),
        contact: l.contact_name || (l.contact_id ? `#${l.contact_id}` : '—'),
        sourceLabel: sourceLabel(l.source),
        detail: l.source_detail || '',
        townLabel: townLabel(l.town),
        channel: l.channel,
        statusLabel: STATUS_LABELS[l.status] || l.status,
        actions: STATUSES.filter((st) => st !== l.status).map((st) => ({ label: STATUS_LABELS[st], href: `/crm/leads?project=${ctx.project.id}&action=status&lead=${l.id}&status=${st}`, method: 'post' })),
      })),
      note: recent.length ? undefined : 'Nothing captured yet. Leads land here from the instant estimator, the booking pages and the AI Receptionist while capture is on.',
    },
  ];
  if (baseline) {
    const last30 = countLeads(rows, 30);
    tables.push({
      title: 'Measured vs baseline (Acme Roofing)',
      columns: [{ key: 'measure', label: 'Measure' }, { key: 'baseline', label: 'Baseline (pre-tracking)' }, { key: 'measured', label: 'Measured now' }],
      rows: [
        { measure: 'Leads per month', baseline: `${baseline.modeledLeadsPerMonth} — a model, not a count`, measured: `${last30.total} in the last 30 days` },
        { measure: 'Google clicks (28 days)', baseline: `${baseline.googleClicks28d} — measured, Search Console`, measured: 'Clicks are not leads; this register counts leads' },
      ],
      note: baseline.note,
    });
  }

  // KW Wave 2 F5: the lead pool + routing state ride the same page. Mode 'direct' (the
  // default) pools nothing; the section still renders so the team can turn routing on.
  const routing = await leadPool.getRoutingSettings(s).catch(() => ({ mode: 'direct', paused: [], sources: [] }));
  const poolOpen = await leadPool.listPool(s, { open: true }).catch(() => []);
  const team = await leadPool.members(s).catch(() => []);
  const myPaused = routing.paused.includes(Number(s.userId));
  tables.push({
    title: `Lead pool — ${poolOpen.length} waiting to be claimed (routing: ${routing.mode.replace('_', '-')})`,
    columns: [
      { key: 'contact', label: 'Lead' }, { key: 'sourceLabel', label: 'Source' }, { key: 'pooled', label: 'Pooled' },
      { key: 'actions', label: '', kind: 'actions' },
    ],
    rows: poolOpen.map((r) => ({
      contact: r.contact_name || `#${r.contact_id}`,
      sourceLabel: r.source || r.contact_source || '',
      pooled: fmtDate(r.pooled_at),
      actions: [{ label: 'Claim', href: `/crm/leads?project=${ctx.project.id}&action=claim&pool=${r.id}`, method: 'post' }],
    })),
    note: routing.mode === 'direct' ? 'Lead routing is off (direct mode): new leads keep their usual owner. An owner or admin can turn on the pool or round-robin below.' : (poolOpen.length ? undefined : 'Nobody is waiting. New leads from the enrolled sources land here.'),
  });
  tables.push({
    title: 'Lead routing',
    columns: [{ key: 'who', label: 'Person' }, { key: 'state', label: 'Round-robin', kind: 'chip' }, { key: 'actions', label: '', kind: 'actions' }],
    rows: team.map((m) => ({
      who: m.name || m.email || `#${m.id}`,
      state: routing.paused.includes(Number(m.id)) ? 'Paused' : 'Active',
      actions: Number(m.id) === Number(s.userId) ? [{ label: myPaused ? 'Resume me' : 'Pause me', href: `/crm/leads?project=${ctx.project.id}&action=pause&paused=${myPaused ? '0' : '1'}`, method: 'post' }] : [],
    })),
    note: ['owner', 'admin'].includes(ctx.user?.role || '')
      ? `Mode: ${routing.mode}. Enrolled sources: ${routing.sources.join(', ') || 'none'}. Change mode: /crm/leads?action=routing&mode=direct|pool|round_robin (POST, owner/admin).`
      : `Mode: ${routing.mode}. Only an owner or admin can change routing.`,
  });

  return {
    state: 'ok',
    message: notice || undefined,
    extra: { routing, pool_open: poolOpen, team: team.map((m) => ({ id: Number(m.id), name: m.name || '', email: m.email || '', paused: routing.paused.includes(Number(m.id)) })) },
    flash: on ? undefined : 'Lead capture is OFF on this server (CRM_LEAD_TRACKING is not set). The estimator, booking pages and AI Receptionist are not recording leads; the counts below are only what was captured while it was on.',
    tabs: WINDOWS.map((w) => ({ key: String(w), label: `${w} days` })),
    kpis: [
      { label: `Leads (last ${days} days)`, value: counts.total, sub: 'captured in the register' },
      { label: 'Booked', value: counts.booked, sub: `of ${counts.total} in the window` },
      { label: 'Top source', value: counts.bySource[0] ? sourceLabel(counts.bySource[0].key) : '—', sub: counts.bySource[0] ? `${counts.bySource[0].count} leads` : 'nothing captured yet' },
      { label: 'Top town', value: counts.byTown[0] ? townLabel(counts.byTown[0].key) : '—', sub: counts.byTown[0] ? `${counts.byTown[0].count} leads` : '' },
      { label: 'Capture', value: on ? 'on' : 'off', sub: on ? 'CRM_LEAD_TRACKING=1' : 'CRM_LEAD_TRACKING not set' },
    ],
    tables,
    source: { name: 'Lead register (own data, migration 530)', fetchedAt: new Date(), cost: 0, cached: false },
    computed: 'One row per captured lead (lead_events): the public estimator and the public booking pages record a form lead classified from the landing UTM / referring site, the AI Receptionist records a call lead for a caller who was not already a contact. Every capture is idempotent on its source record (submission / appointment / call), best-effort, and only while CRM_LEAD_TRACKING=1. Source and town rules: src/leads/tracking.js. The baseline table (Acme Roofing only) is the 2026-11-30 pre-tracking measurement; its leads figure is labelled a model wherever it appears.',
  };
});
