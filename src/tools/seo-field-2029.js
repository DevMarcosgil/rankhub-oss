// SEO > Field-to-Search & Agentic Hub (2029 Retrospective, flag SEO_FIELD_2029=1).
// Two-file tool adapter over src/seo/field-seo-2029.js. Reads honor query.mode so
// REST/MCP read calls (run=false, action stripped) can request readiness, evidence,
// attribution, discovery, or calculate. Money figures (and unapproved draft prices)
// are redacted when the caller lacks money.view.
import { registerTool } from './registry.js';
import { config } from '../config.js';
import { can } from '../security.js';
import {
  ALLOWED_UNITS,
  mineFieldEstimateEvidence,
  mineCityWorkProof,
  listEvidenceSnapshots,
  listCityProofs,
  approveEvidenceSnapshot,
  archiveEvidenceSnapshot,
  approveCityProof,
  archiveCityProof,
  calculateScaledBand,
  evaluateSnapshotsDrift,
  pushEvidenceDraftToWordPress,
  saveAgenticSettings,
  attributionReport2029,
  agenticReadinessAudit,
} from '../seo/field-seo-2029.js';

const TABS = ['readiness', 'evidence', 'attribution', 'discovery'];
const DONE = {
  'mine-evidence': 'Evidence snapshot mined from locked estimates.',
  'approve-snapshot': 'Snapshot approved for public agent discovery.',
  'archive-snapshot': 'Snapshot archived.',
  'mine-city-proof': 'City work proof pack mined from active jobs.',
  'approve-city-proof': 'City work proof pack approved for public discovery.',
  'archive-city-proof': 'City work proof pack archived.',
  'save-agentic-settings': 'Agent discovery settings saved.',
  'push-wp-draft': 'Verified answer-block draft sent to WordPress.',
};

function canSeeMoney(ctx) {
  if (!ctx?.user) return false;
  if (['owner', 'admin'].includes(ctx.user.role)) return true;
  if (Array.isArray(ctx.req?.auth?.permissions) && ctx.req.auth.permissions.includes('money.view')) return true;
  return can(ctx.req?.auth, 'money.view');
}

function redactMoney(attribution) {
  if (!attribution) return attribution;
  return {
    ...attribution,
    redacted: true,
    surfaces: attribution.surfaces.map((s) => ({
      ...s,
      estimated_rcv_cents: null,
      signed_proposal_cents: null,
      posted_revenue_cents: null,
      spend_cents: null,
      cost_per_lead_cents: null,
      net_roi_bp: null,
    })),
    totals: {
      ...attribution.totals,
      estimated_rcv_cents: null,
      signed_proposal_cents: null,
      posted_revenue_cents: null,
      spend_cents: null,
      net_roi_bp: null,
    },
  };
}

function redactSnapshots(snapshots) {
  return (snapshots || []).map((s) => {
    if (s.status === 'approved') return s;
    return {
      ...s,
      min_unit_cents: null,
      q1_unit_cents: null,
      median_unit_cents: null,
      q3_unit_cents: null,
      max_unit_cents: null,
      jsonld_graph: null,
    };
  });
}

registerTool('seo/field-2029', async (ctx) => {
  if (!ctx.project) {
    return { state: 'empty', message: 'Select a project to open the Field-to-Search & Agentic Hub.' };
  }
  const req = ctx.req || {};
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const query = req.query && typeof req.query === 'object' ? req.query : {};
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  const rawMode = String(field('tab') ?? query.mode ?? field('mode') ?? 'readiness').toLowerCase();
  const tab = TABS.includes(rawMode) ? rawMode : (rawMode === 'calculate' ? 'evidence' : 'readiness');
  const scope = {
    workspaceId: Number(ctx.workspace.id),
    projectId: Number(ctx.project.id),
    userId: ctx.user?.id ?? null,
    role: ctx.user?.role || 'member',
  };
  const moneyVisible = canSeeMoney(ctx);
  const vm = {
    state: 'ok',
    view: 'seo-field-2029',
    source: { name: 'Locked Field Estimates + Field Photos + Vendor Measures + Books Ledger', fetchedAt: new Date().toISOString(), cost: 0 },
    computed: 'Unit rates are BigInt integer cents rounded half-up (roundDiv). Price bands require k >= 5 locked estimates and city proofs require n >= 3 active jobs, both with PII scrubbing and SHA-256 provenance hashing. Attribution joins field_jobs, lead_events fallback, latest locked field_estimates, signed field_proposals, and Books ledger lines (including cross-period revenue).',
    extra: {
      tab,
      tabs: TABS,
      units: ALLOWED_UNITS,
      isAdmin: ['owner', 'admin'].includes(scope.role),
      moneyVisible,
      mineResult: null,
      cityProofResult: null,
      calcResult: null,
      wpDraftResult: null,
      snapshots: [],
      cityProofs: [],
      driftBySnapshot: {},
      audit: null,
      attribution: null,
      projectDomain: ctx.project.domain || '',
      appUrl: config.appUrl,
    },
  };

  if (req.method === 'POST') {
    const action = String(field('action') || '').trim();
    try {
      if (action === 'mine-evidence') {
        const res = await mineFieldEstimateEvidence(scope, {
          city: field('city'),
          state: field('state'),
          service_label: field('service_label'),
          unit_code: field('unit_code'),
          work_type: field('work_type'),
          date_from: field('date_from'),
          date_to: field('date_to'),
        }, { projectDomain: ctx.project.domain || '', projectName: ctx.project.name || '', appUrl: config.appUrl });
        vm.extra.mineResult = res;
        if (!res.ok) {
          vm.state = 'needs';
          vm.message = vm.flash = res.message;
        } else {
          vm.flash = DONE[action];
        }
      } else if (action === 'approve-snapshot') {
        await approveEvidenceSnapshot(scope, { snapshot_id: field('snapshot_id') });
        vm.flash = DONE[action];
      } else if (action === 'archive-snapshot') {
        await archiveEvidenceSnapshot(scope, { snapshot_id: field('snapshot_id') });
        vm.flash = DONE[action];
      } else if (action === 'mine-city-proof') {
        const res = await mineCityWorkProof(scope, {
          city: field('city'),
          state: field('state'),
          service_label: field('service_label'),
        });
        vm.extra.cityProofResult = res;
        if (!res.ok) {
          vm.state = 'needs';
          vm.message = vm.flash = res.message;
        } else {
          vm.flash = DONE[action];
        }
      } else if (action === 'approve-city-proof') {
        await approveCityProof(scope, { proof_id: field('proof_id') });
        vm.flash = DONE[action];
      } else if (action === 'archive-city-proof') {
        await archiveCityProof(scope, { proof_id: field('proof_id') });
        vm.flash = DONE[action];
      } else if (action === 'push-wp-draft') {
        const res = await pushEvidenceDraftToWordPress(scope, { snapshot_id: field('snapshot_id') }, { appUrl: config.appUrl });
        vm.extra.wpDraftResult = res;
        if (!res.ok) {
          vm.state = res.state === 'needs' ? 'needs' : 'error';
          vm.message = vm.flash = res.message;
        } else {
          vm.flash = res.message;
        }
      } else if (action === 'save-agentic-settings') {
        await saveAgenticSettings(scope, {
          agent_discovery_enabled: field('agent_discovery_enabled'),
          expose_ai_booking: field('expose_ai_booking'),
          public_estimator_url: field('public_estimator_url'),
          booking_url: field('booking_url'),
          robots_txt_snapshot: field('robots_txt_snapshot'),
        }, { projectDomain: ctx.project.domain || '', appUrl: config.appUrl });
        vm.flash = DONE[action];
      } else if (action) {
        vm.statusCode = 400;
        vm.error = vm.flash = `Unknown action '${action}'.`;
      }
    } catch (e) {
      if (!e.crm) throw e;
      vm.statusCode = e.statusCode;
      vm.error = vm.flash = e.message;
    }
  }

  if ((rawMode === 'calculate' || (field('snapshot_id') && field('quantity'))) && req.method !== 'POST') {
    try {
      if (moneyVisible) {
        vm.extra.calcResult = await calculateScaledBand(scope, { snapshot_id: field('snapshot_id'), quantity: field('quantity') });
      }
    } catch (e) {
      if (!e.crm) throw e;
      vm.statusCode = e.statusCode;
      vm.error = vm.flash = e.message;
    }
  }

  const [audit, rawSnapshots, cityProofs, rawAttr] = await Promise.all([
    agenticReadinessAudit(scope, { project: ctx.project, appUrl: config.appUrl }),
    listEvidenceSnapshots(scope),
    listCityProofs(scope),
    attributionReport2029(scope, {
      from: field('from') || '',
      to: field('to') || '',
      basis: field('basis') || 'accrual',
    }),
  ]);
  const driftBySnapshot = moneyVisible ? await evaluateSnapshotsDrift(scope, rawSnapshots) : {};
  const snapshots = moneyVisible ? rawSnapshots : redactSnapshots(rawSnapshots);
  const attribution = moneyVisible ? rawAttr : redactMoney(rawAttr);
  vm.extra.audit = audit;
  vm.extra.snapshots = snapshots;
  vm.extra.cityProofs = cityProofs;
  vm.extra.driftBySnapshot = driftBySnapshot;
  vm.extra.attribution = attribution;

  vm.kpis = [
    { label: 'Agentic readiness', value: `${audit.readiness.score}/100`, sub: 'AI crawler + entity + proof + intake' },
    { label: 'Approved price bands', value: String(audit.approvedSnapshots.length), sub: 'k-anonymous (n>=5)' },
    { label: 'Approved city proofs', value: String(audit.approvedCityProofs.length), sub: 'jobs + photos + measures (n>=3)' },
    {
      label: 'Posted Books revenue',
      value: moneyVisible ? `$${(Number(attribution.totals.posted_revenue_cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'Hidden',
      sub: `${attribution.basis} basis · ${attribution.totals.leads} leads`,
    },
  ];
  return vm;
}, { cost: 'local' });
