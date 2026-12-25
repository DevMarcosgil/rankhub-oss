// Native detail and report reads. Scope comes from the same request-local
// resolver as the write APIs. Only project fields needed by a screen leave here.
import { q, one } from '../db.js';
import { dealVisibilitySql, listPipelines, moveOpportunity, createOpportunityTx, createContactTx, listContacts } from '../crm/store.js';
import { contactOwnSql, jobFilterSql } from '../field/job-access.js';
import { listConversations } from '../crm/messaging.js';
import { readProposal } from '../field/proposals.js';
import { listEstimators, setEstimatorActive, gatePasses } from '../field/estimator.js';
import { listEstimates, createEstimate } from '../field/estimating.js';
import { listJobs } from '../field/store.js';
import { listApprovals, decideApproval, readApproval } from '../pm/approvals.js';
import { settingsRow, dollars } from '../books/charts.js';
import { profitAndLoss } from '../books/financials.js';
import { summary as vendorSummary } from '../books/form1099.js';
import { contactHealth } from '../crm/health.js'; // KW Wave 1 F1
import { latestSummary } from '../crm/contact-summary.js'; // KW Wave 1 F3
import { contactTimeline } from '../crm/timeline.js'; // KW Wave 1 F4

const pair = (s) => [s.workspaceId, s.projectId];

export async function conversationList(scope, { kind = '', search = '' } = {}) {
  const rows = await listConversations(scope, { kind, search });
  return rows.map((c) => ({
    id: Number(c.id),
    contact_id: c.contact_id ? Number(c.contact_id) : null,
    contact_name: c.contact_name,
    contact_phone: c.contact_phone || '',
    contact_email: c.contact_email || '',
    channel: c.channel,
    preview: c.last_preview || '',
    unread: c.unread,
  }));
}

export function relatedReads(scopeFor, { contactShape, invoiceShape, displayJobRows, photoColumns, photoShape }) {
  return {
    async customerRows(args) {
      const s = scopeFor(args);
      const own = await contactOwnSql(s, 'c');
      const visible = await jobFilterSql(s, 'id');
      const customers = await q(`SELECT c.* FROM crm_contacts c
        WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL${own.sql}
        ${args.contactId ? 'AND id=?' : ''} ORDER BY name, id LIMIT 500`,
      [...pair(s), ...own.args, ...(args.contactId ? [args.contactId] : [])]);
      if (!customers.length) return { contacts: [], jobs: [], invoices: [] };
      const ids = customers.map((c) => c.id);
      const placeholders = ids.map(() => '?').join(',');
      // Select by the displayed customer IDs, not just the latest 300 invoices
      // on the entire business. Do not count draft or void bills as owed.
      const [jobs, documents] = await Promise.all([
        q(`SELECT id, project_id, job_code, job_name, description, type, status, contact_id, price_cents, address
             FROM field_jobs WHERE workspace_id=? AND project_id=? AND contact_id IN (${placeholders})
             AND archived_at IS NULL AND deleted_at IS NULL${visible.sql} ORDER BY updated_at DESC, id DESC`, [...pair(s), ...ids, ...visible.args]),
        q(`SELECT id, project_id, contact_id, number, status, total_cents, paid_cents, credited_cents, field_job_id
             FROM crm_documents WHERE workspace_id=? AND project_id=? AND contact_id IN (${placeholders})
             AND kind='invoice' AND status NOT IN ('void','canceled','cancelled') ORDER BY id DESC`, [...pair(s), ...ids]),
      ]);
      const shapedJobs = await displayJobRows(jobs, s);
      const contacts = customers.map((c) => {
        const shaped = contactShape(c);
        if (!shaped.address) {
          const fallbackJob = shapedJobs.find((j) => j.customer_id === shaped.id && j.address);
          if (fallbackJob) return { ...shaped, address: fallbackJob.address };
        }
        return shaped;
      });
      // KW Wave 1 (F1/F3/F4): on a single-customer read, the record also carries its
      // database health, its current AI summary and the head of its unified timeline.
      let health = null; let contactSummary = null; let timeline = null;
      if (args.contactId && customers.length) {
        const cid = Number(args.contactId);
        health = await contactHealth(s, cid).catch(() => null);
        contactSummary = await latestSummary(s, cid).catch(() => null);
        timeline = await contactTimeline(s, cid, { limit: 50 }).catch(() => null);
      }
      return { contacts, jobs: shapedJobs, invoices: documents.map(invoiceShape), health, contactSummary, timeline };
    },

    async conversationData(args) {
      const s = scopeFor(args);
      const conversations = await conversationList(s, args);
      if (!args.thread) return { conversations, selected: null, messages: [] };
      const selected = conversations.find((row) => row.id === args.thread);
      if (!selected) return null;
      // A preview should never mark a thread read. Fetch the newest 100
      // after applying the CRM inbox's assignment and visibility filters.
      const rows = await q(`SELECT id, direction, subject, body, status, created_at FROM crm_messages
        WHERE workspace_id=? AND project_id=? AND conversation_id=? AND status <> 'discarded'
        ORDER BY id DESC LIMIT 100`, [...pair(s), selected.id]);
      return { conversations, selected, messages: rows.reverse() };
    },

    async pipelineData(args) {
      const s = scopeFor(args);
      // readPipeline would create a default pipeline on a GET. Use the same
      // access-filtered pipeline list and deal SQL without initializing one.
      const pipelines = (await listPipelines(s)).map((p) => ({ id: Number(p.id), name: p.name }));
      const selected = args.pipeline ? pipelines.find((p) => p.id === args.pipeline) : pipelines[0];
      if (!selected) return args.pipeline || args.stage ? null : { pipelines, selected: null, stages: [] };
      const visible = await dealVisibilitySql(s, 'o');
      const [stages, deals] = await Promise.all([
        q(`SELECT st.id, st.name FROM crm_stages st JOIN crm_pipelines p
           ON p.workspace_id=st.workspace_id AND p.id=st.pipeline_id
           WHERE p.workspace_id=? AND p.project_id=? AND p.id=? ORDER BY st.position, st.id`, [...pair(s), selected.id]),
        q(`SELECT o.id, o.title, o.contact_id, o.stage_id, o.amount_cents, o.status, c.name AS customer
           FROM crm_opportunities o JOIN crm_stages st ON st.id=o.stage_id AND st.workspace_id=o.workspace_id
           JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.project_id=o.project_id
           WHERE o.workspace_id=? AND o.project_id=? AND st.pipeline_id=? AND o.archived_at IS NULL${visible.sql}
             ${args.stage ? 'AND o.stage_id=?' : ''}
             ${args.search ? 'AND (LOCATE(?,o.title)>0 OR LOCATE(?,c.name)>0)' : ''}
           ORDER BY o.updated_at DESC, o.id DESC LIMIT 300`, [...pair(s), selected.id, ...visible.args,
          ...(args.stage ? [args.stage] : []), ...(args.search ? [args.search, args.search] : [])]),
      ]);
      if (args.stage && !stages.some(stage => stage.id === args.stage)) return null;
      return { pipelines, selected, stages: stages.map((stage) => ({ ...stage,
        deals: deals.filter((d) => d.stage_id === stage.id) })) };
    },

    // Pipelines rebuild 2026-12-20: ROS board writes go through the SAME CRM store functions as Classic —
    // move is crm.moveOpportunity (the board's move action: history, status, job sync, stage trigger included).
    async movePipelineDeal(args) {
      const s = scopeFor(args);
      return moveOpportunity(s, { opportunity_id: args.opportunityId, stage_id: args.stageId, expected_stage_id: args.expectedStageId });
    },
    async createPipelineDeal(args) {
      const s = scopeFor(args);
      return createOpportunityTx(s, { contact_id: args.contactId, stage_id: args.stageId, title: args.title, amount_cents: args.amountCents });
    },
    async createPipelineContact(args) {
      const s = scopeFor(args);
      return createContactTx(s, { name: args.name, phone: args.phone || '', email: args.email || '' });
    },
    async searchPipelineContacts(args) {
      const s = scopeFor(args);
      const found = await listContacts(s, { search: String(args.search || '').slice(0, 160), limit: 20 });
      return found.items.map((c) => ({ id: Number(c.id), name: c.name }));
    },

    async gallery(args) {
      const s = scopeFor(args);
      const { customer, search, stage, page } = args;
      const own = await contactOwnSql(s, 'c');
      const visible = await jobFilterSql(s, 'j.id');
      const active = 'c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL';
      const jobs = `FROM field_jobs j JOIN crm_contacts c ON c.id=j.contact_id
        AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
        WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL
        AND ${active}${visible.sql}${own.sql}`;
      const jobArgs = [...pair(s), ...visible.args, ...own.args];
      const selected = customer ? await one(`SELECT c.id, c.name ${jobs} AND c.id=? LIMIT 1`, [...jobArgs, customer]) : null;
      if (customer && !selected) return null;
      const query = [...jobArgs];
      let filters = '';
      if (customer) { filters += ' AND c.id=?'; query.push(customer); }
      if (stage) { filters += ' AND p.stage=?'; query.push(stage); }
      if (search) {
        // Do not make a restricted user's hidden prices discoverable by search.
        filters += ` AND (LOCATE(?,c.name)>0 OR LOCATE(?,j.job_code)>0 OR LOCATE(?,j.address)>0${s.canMoney ? ' OR LOCATE(?,p.caption)>0' : ''})`;
        query.push(search, search, search);
        if (s.canMoney) query.push(search);
      }
      const rows = await q(`SELECT ${photoColumns}, (p.storage_path IS NOT NULL OR p.drive_url IS NOT NULL) AS has_original,
        c.name AS customer_name, c.id AS customer_id, j.job_code
        FROM field_photos p
        JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id
        JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
        WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL AND p.archived_at IS NULL AND p.kind='photo'
          AND j.deleted_at IS NULL AND ${active}${visible.sql}${own.sql}${filters}
        ORDER BY p.id DESC LIMIT 25 OFFSET ?`, [...query, (page - 1) * 24]);
      return {
        selected, hasMore: rows.length > 24,
        photos: rows.slice(0, 24).map(p => ({ ...photoShape(p, s), hasOriginal: !!p.has_original, customer: p.customer_name,
          customerId: p.customer_id, jobCode: p.job_code })),
      };
    },

    async instantLinks(args) {
      const s = scopeFor(args);
      const [links, verified] = await Promise.all([listEstimators(s), gatePasses(s.workspaceId)]);
      return { verified, links: links.map(({ id, name, active, leads, priced }) => ({ id, name, active, leads, priced })) };
    },

    async changeInstantLink(args) {
      const s = scopeFor(args);
      if (!s.canEditMoney) throw Object.assign(new Error('Access denied'), { statusCode: 403 });
      await setEstimatorActive(s, { id: args.id, active: args.active });
      const row = await one('SELECT active FROM field_estimators WHERE workspace_id=? AND project_id=? AND id=?', [...pair(s), args.id]);
      return row && Boolean(row.active) === args.active;
    },

    async estimateRows({ projectId, filter = 'all', draft, page = 1, search = '' }) {
      const s = scopeFor({ projectId });
      const visible = await jobFilterSql(s, 'j.id');
      // Each field proposal is backed by a CRM document. Resolve its job,
      // status and editor by joining on the document, never by matching IDs.
      const sources = [];
      const values = [];
      if (filter === 'all' || filter === 'estimate' || filter === 'insurance') {
        sources.push(`SELECT e.id, 'field' AS source, e.name AS title, e.status, e.updated_at, NULL AS number,
          'estimate' AS kind, e.kind AS estimate_kind, NULL AS proposal_id, NULL AS total_cents, e.totals AS field_totals,
          c.name AS customer, j.id AS job_id, j.job_code
          FROM field_estimates e JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id AND j.project_id=e.project_id
          LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
          WHERE e.workspace_id=? AND e.project_id=? AND e.deleted_at IS NULL AND j.deleted_at IS NULL${visible.sql}`);
        values.push(...pair(s), ...visible.args);
      }
      const kinds = { all: ['estimate','proposal'], estimate: ['estimate'], proposal: ['proposal'], drafts: ['proposal'] };
      if (filter !== 'insurance') {
        sources.push(`SELECT d.id, 'crm' AS source, d.title, COALESCE(p.status,d.status) AS status,
          GREATEST(d.updated_at,COALESCE(p.updated_at,d.updated_at)) AS updated_at, d.number, d.kind, NULL AS estimate_kind, p.id AS proposal_id,
          CASE WHEN p.id IS NOT NULL AND p.chosen_option IS NULL THEN NULL ELSE d.total_cents END AS total_cents, NULL AS field_totals,
          c.name AS customer, j.id AS job_id, j.job_code
          FROM crm_documents d
          LEFT JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id AND c.project_id=d.project_id
          LEFT JOIN field_proposals p ON p.document_id=d.id AND p.workspace_id=d.workspace_id AND p.project_id=d.project_id
          LEFT JOIN field_jobs j ON j.id=COALESCE(p.job_id,d.field_job_id) AND j.workspace_id=d.workspace_id AND j.project_id=d.project_id
          WHERE d.workspace_id=? AND d.project_id=? AND d.kind IN (?) AND j.deleted_at IS NULL${visible.sql}
            ${filter === 'drafts' ? "AND d.status='draft' AND COALESCE(p.status,d.status)='draft'" : ''}
            ${draft ? 'AND d.id=?' : ''}`);
        values.push(...pair(s), kinds[filter], ...visible.args);
        if (draft) values.push(draft);
      }
      const records = await q(`SELECT * FROM (${sources.join(' UNION ALL ')}) AS sales
        ${search ? 'WHERE LOCATE(?,title)>0 OR LOCATE(?,customer)>0 OR LOCATE(?,number)>0 OR LOCATE(?,job_code)>0' : ''}
        ORDER BY updated_at DESC, source, id DESC LIMIT 25 OFFSET ?`,
      [...values, ...(search ? [search, search, search, search] : []), (page - 1) * 24]);
      const parseTotals = (raw) => {
        if (!raw) return null;
        if (typeof raw === 'object') return raw;
        try { return JSON.parse(String(raw)); } catch { return null; }
      };
      const rows = records.slice(0, 24).map(d => {
        let rcvCents = null;
        let netClaimCents = null;
        let amount = s.canMoney === false ? null : d.total_cents;
        if (d.source === 'field' && s.canMoney !== false) {
          const ft = parseTotals(d.field_totals);
          if (ft && typeof ft === 'object') {
            rcvCents = ft.rcv_cents != null ? Number(ft.rcv_cents) : null;
            netClaimCents = ft.net_claim_cents != null ? Number(ft.net_claim_cents) : null;
            if (rcvCents != null && rcvCents > 0) amount = rcvCents;
          }
        }
        return {
          id: d.id, kind: d.kind, estimateKind: d.estimate_kind || null, source: d.source, title: d.title, number: d.number, jobId: d.job_id, jobCode: d.job_code,
          customer: d.customer, status: d.status, amount, rcvCents, netClaimCents, updated: d.updated_at,
          href: d.source === 'field' ? '/field/estimate?project=' + projectId + '&id=' + d.id
            : d.proposal_id ? '/field/proposal?project=' + projectId + '&id=' + d.proposal_id
              : '/crm/payments?project=' + projectId + '&doc=' + d.id,
        };
      });
      if (draft) {
        if (!records.length) return null;
        if (records[0].proposal_id) {
          const detail = await readProposal(s, records[0].proposal_id);
          if (detail.status !== 'draft' || detail.document_id !== draft) return null;
          rows[0].options = detail.options.map(o => ({ label: o.label || o.key,
            amount: o.ready && Number(o.total_cents) > 0 ? o.total_cents : null }));
        } else {
          rows[0].options = await q(`SELECT description AS label, line_total_cents AS amount FROM crm_document_lines
            WHERE workspace_id=? AND project_id=? AND document_id=? ORDER BY position, id`, [...pair(s), draft]);
        }
      }
      return { rows, hasMore: records.length > 24 };
    },

    // Jobs a new estimate can start from (owner, Dec 12: start an estimate
    // from the ROS screen). Minimal picker shape, project-scoped by scopeFor.
    async jobOptions(args) {
      const s = scopeFor(args);
      const rows = await listJobs(s, {});
      return rows.map((j) => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '', status: j.status }));
    },

    // The one write on this screen: create a draft field estimate on a job
    // of THIS project (createEstimate's ownedJob check refuses other
    // projects' jobs). The caller lands in the Classic editor to build it.
    async startEstimate(args) {
      const s = { ...scopeFor(args), userId: args.userId };
      return createEstimate(s, { job_id: args.jobId, name: args.name, kind: args.kind });
    },

    async approvalRows(args) {
      return (await listApprovals(scopeFor(args), { status: args.status })).map((a) => ({
        title: a.wo_title, property: a.property_name, owner: a.owner_name,
        status: a.status_label, amount: a.amount_cents,
        ...(args.includeHistory ? {
          id: a.id, revision: a.revision, unit: a.unit_label, workOrderId: a.work_order_id,
          orderStatus: a.wo_status_label, decision: a.status, via: a.via,
          requestedAt: a.created_at, decidedAt: a.decided_at, note: a.decided_note,
          amountLabel: '$' + dollars(a.amount_cents),
        } : {}),
      }));
    },

    async recordOwnerDecision(args) {
      const scope = scopeFor(args);
      if (!scope.canDecideApproval) throw Object.assign(new Error('Access denied'), { statusCode: 403 });
      const result = await decideApproval(scope, {
        approval_id: args.id, expectedRevision: args.revision, decision: args.decision, note: args.note,
      });
      const saved = await readApproval(scope, args.id);
      if (saved.status !== result.status || saved.via !== 'staff' || saved.revision !== args.revision + 1 ||
          !saved.decided_at || saved.decided_note !== args.note.trim()) {
        throw new Error('Approval read-back failed');
      }
      return saved;
    },

    async yearReport(args) {
      const s = scopeFor(args);
      const settings = await settingsRow(s);
      if (!settings?.chart) return { started: false };
      const year = args.year;
      if (args.vendors) {
        const summary = await vendorSummary(s, { year });
        // Never return vendor addresses, tax IDs or W-9 document IDs.
        return { started: true, live: summary.live, rows: summary.rows.map((r) => ({
          name: r.name, paid: dollars(r.paid_cents), card: dollars(r.card_cents), w9: r.w9,
        })) };
      }
      const pl = await profitAndLoss(s, { basis: 'cash', from: year + '-01-01', to: year + '-12-31' });
      return { started: true, live: !!settings.backfill_from, totals: {
        income: dollars(pl.total_income), costs: dollars(pl.total_cogs),
        expenses: dollars(pl.total_expenses), net: dollars(pl.net_income),
      } };
    },

    async receiptsForDay(args) {
      const s = scopeFor(args);
      const rows = await q(`SELECT method, amount_cents FROM crm_manual_payments
        WHERE workspace_id=? AND project_id=? AND received_on=? AND reversed_at IS NULL`,
      [...pair(s), args.date]);
      return rows.map((r) => ({ ...r, method: r.method === 'ach' ? 'bank_transfer' : r.method }));
    },
  };
}
