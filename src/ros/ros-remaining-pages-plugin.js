/**
 * RankHub ROS — Remaining Native Pages Plugin (Gemini, 2026-12-11)
 * Base: live main 45a35687996f670eb4c8755bda123aa15a828bd2
 *
 * Companion to src/ros/ros-pages-plugin.js (which owns the 8 live demo pages
 * and stays untouched except the customer card href). Mounted ONLY from
 * registerRosAllRoutes when ROS_FULL_SUITE is enabled; flag OFF mounts 0 routes.
 *
 * Routes registered (all answer ?format=json with their view model):
 *   1. GET  /ros/approvals            — Owner Approvals (pending, decide, signature, history)
 *      POST /ros/approvals/:id/decide — Record approve/decline (+ optional signature)
 *   2. GET  /ros/pipeline             — CRM Pipeline (stages + deals from crm_opportunities)
 *   3. GET  /ros/estimates            — Estimates & Proposals (crm_documents + field_proposals)
 *   4. GET  /ros/messages             — Messages (real crm_conversations + crm_messages)
 *   5. GET  /ros/customers/:id        — Customer Detail (contact + jobs + invoices + summary)
 *   6. GET  /ros/money/tax-pack       — Year-End Tax Pack (null-honest mileageRateCents)
 *      GET  /ros/money/1099           — Subcontractor 1099 Tracker ($600 threshold + W-9)
 *      GET  /ros/money/eod            — End-of-Day Bank Deposit Summary
 */

import { formatNullHonestMoney, sanitizeContractorCopy } from './ros-universal-schema.js';
import { buildTaxPackSummary } from './ros-tax-pack-engine.js';
import { buildSubcontractor1099ViewModel } from './ros-subcontractor-engine.js';
import { buildEndOfDaySummary } from './ros-eod-deposit-engine.js';

const money = (cents) =>
  formatNullHonestMoney(cents == null ? null : Number(cents), { emptyLabel: '$0.00' });

const APPROVAL_TABS = Object.freeze([
  { key: 'pending', label: 'Pending' },
  { key: 'approved', label: 'Approved' },
  { key: 'declined', label: 'Declined' },
  { key: 'expired', label: 'Expired' },
  { key: 'all', label: 'All' },
]);

const MESSAGE_KINDS = Object.freeze([
  { key: '', label: 'All' },
  { key: 'emails', label: 'Emails' },
  { key: 'texts', label: 'Texts' },
]);

const ESTIMATE_TABS = Object.freeze([
  { key: 'all', label: 'All' },
  { key: 'estimate', label: 'Estimates' },
  { key: 'insurance', label: 'Insurance Estimates' },
  { key: 'proposal', label: 'Proposals' },
  { key: 'field_proposal', label: 'Field Drafts' },
]);

export function registerRosRemainingPagesRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];

  const projectIdOf = (req) =>
    Number(req.query?.project || req.body?.project || req.activeProject?.id || 0) || null;

  const projectNameOf = async (projectId) => {
    if (!projectId || !store?.getSettingsData) return '';
    try {
      const data = await store.getSettingsData({ projectId });
      return data?.project?.name || '';
    } catch {
      return '';
    }
  };

  const page = async (req, reply, template, locals, jsonPayload, backHref) => {
    if (req.query?.format === 'json') return jsonPayload;
    if (typeof reply.view !== 'function') return jsonPayload;
    const projectName = await projectNameOf(locals.projectId);
    return reply.view(template, {
      ...locals,
      uiShell: 'ros',
      rosSchema: {
        zones: {
          topbar: {
            project_name: projectName || 'RankHub',
            classic_toggle_href: '?mode=classic',
          },
        },
      },
      rosBack: backHref ? { back_url: backHref, back_label: 'Back' } : null,
    });
  };

  // ================================================================
  // 1. OWNER APPROVALS — /ros/approvals & POST /ros/approvals/:id/decide
  // ================================================================
  app.get('/ros/approvals', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawStatus = String(req.query?.status || 'pending').trim().toLowerCase();
    const activeStatus = APPROVAL_TABS.some((t) => t.key === rawStatus) ? rawStatus : 'pending';
    const propertyId = Number(req.query?.property_id || 0) || null;

    const data = store?.getOwnerApprovalsData
      ? await store.getOwnerApprovalsData({ projectId, status: activeStatus, propertyId })
      : { items: [], history: [], counts: { pending: 0, approved: 0, declined: 0, expired: 0, all: 0 }, permissions: { canView: true, canMoney: true, canDecide: false } };

    const perms = data.permissions || { canView: true, canMoney: true, canDecide: false };
    if (perms.canView === false) {
      return reply.code(403).send({ error: 'You do not have permission to view owner approvals.' });
    }

    const formatRow = (a) => {
      const amtCents = a.amount_cents != null ? Number(a.amount_cents) : null;
      const zeroDollarBlocked = amtCents != null && amtCents <= 0;
      return {
        ...a,
        title: sanitizeContractorCopy(a.wo_title || a.title || `Approval #${a.id}`),
        property_name: sanitizeContractorCopy(a.property_name || 'Unassigned property'),
        owner_name: sanitizeContractorCopy(a.owner_name || 'Property owner'),
        amount_cents: perms.canMoney ? amtCents : null,
        amount_display: perms.canMoney ? formatNullHonestMoney(amtCents) : 'Hidden',
        zero_dollar_blocked: zeroDollarBlocked,
        can_decide_row: Boolean(perms.canDecide && a.status === 'pending' && !zeroDollarBlocked),
        job_href: a.job_id ? `/ros/jobs/${encodeURIComponent(String(a.job_id))}?project=${projectId || ''}` : null,
      };
    };

    const items = (data.items || []).map(formatRow);
    const history = (data.history || []).map(formatRow);
    const counts = data.counts || {
      pending: items.filter((i) => i.status === 'pending').length,
      approved: history.filter((i) => i.status === 'approved').length,
      declined: history.filter((i) => i.status === 'declined').length,
      expired: history.filter((i) => i.status === 'expired').length,
      all: items.length,
    };

    const view = {
      project_id: projectId,
      active_status: activeStatus,
      tabs: APPROVAL_TABS.map((t) => ({
        ...t,
        active: t.key === activeStatus,
        count: counts[t.key] ?? 0,
        href: `/ros/approvals?project=${projectId || ''}&status=${t.key}`,
      })),
      permissions: perms,
      counts,
      items,
      history,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
    };

    return page(req, reply, 'ros/page-approvals.ejs', { projectId, view }, view, '/library/app/jobs');
  });
  routes.push('GET /ros/approvals');

  app.post('/ros/approvals/:id/decide', async (req, reply) => {
    const projectId = projectIdOf(req);
    const approvalId = Number(req.params?.id || 0);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const decision = String(body.decision || '').trim().toLowerCase();
    const note = sanitizeContractorCopy(body.note || '').slice(0, 500);
    const signerName = sanitizeContractorCopy(body.signer_name || '').slice(0, 120);
    const signatureDataUrl = String(body.signature_data_url || '').trim();

    if (!approvalId || !['approve', 'decline'].includes(decision)) {
      return reply.code(400).send({ error: 'Valid approval id and decision (approve or decline) are required.' });
    }
    if (!store?.decideOwnerApproval) {
      return reply.code(501).send({ error: 'Owner approval decision handler is not configured.' });
    }

    try {
      const result = await store.decideOwnerApproval({
        projectId,
        approval_id: approvalId,
        decision,
        note,
        signer_name: signerName,
        signature_data_url: signatureDataUrl,
      });

      if (req.query?.format === 'json' || String(req.headers?.accept || '').includes('application/json')) {
        return { ok: true, result };
      }
      const label = decision === 'approve' ? 'Approval recorded.' : 'Decline recorded.';
      return reply.redirect(`/ros/approvals?project=${projectId || ''}&saved=${encodeURIComponent(label)}`, 303);
    } catch (err) {
      const code = Number(err?.statusCode || err?.status) || 400;
      return reply.code(code).send({ error: sanitizeContractorCopy(err?.message || 'Could not record decision.') });
    }
  });
  routes.push('POST /ros/approvals/:id/decide');

  // ================================================================
  // 2. PIPELINE — /ros/pipeline
  // ================================================================
  app.get('/ros/pipeline', async (req, reply) => {
    const projectId = projectIdOf(req);
    const pipelineId = Number(req.query?.pipeline || 0) || null;
    const data = store?.getPipelineData
      ? await store.getPipelineData({ projectId, pipelineId })
      : { pipelines: [], activePipeline: null, stages: [], deals: [] };

    const dealsByStage = new Map();
    const deals = (data.deals || []).map((d) => {
      const amt = d.amount_cents != null ? Number(d.amount_cents) : null;
      const item = {
        ...d,
        title: sanitizeContractorCopy(d.title || 'Untitled Deal'),
        contact_name: sanitizeContractorCopy(d.contact_name || 'No contact'),
        amount_cents: amt,
        amount_display: formatNullHonestMoney(amt, { emptyLabel: 'Not priced' }),
        contact_href: d.contact_id
          ? `/ros/customers/${encodeURIComponent(String(d.contact_id))}?project=${projectId || ''}`
          : null,
        classic_href: `/crm/opportunities?project=${projectId || ''}`,
      };
      const sid = Number(d.stage_id);
      if (!dealsByStage.has(sid)) dealsByStage.set(sid, []);
      dealsByStage.get(sid).push(item);
      return item;
    });

    const stages = (data.stages || []).map((s) => {
      const stageDeals = dealsByStage.get(Number(s.id)) || [];
      const stageTotalCents = stageDeals.reduce((sum, d) => sum + Number(d.amount_cents || 0), 0);
      return {
        ...s,
        name: sanitizeContractorCopy(s.name || 'Stage'),
        deals: stageDeals,
        count: stageDeals.length,
        total_cents: stageTotalCents,
        total_display: money(stageTotalCents),
      };
    });

    const openDeals = deals.filter((d) => String(d.status || 'open').toLowerCase() === 'open');
    const openTotalCents = openDeals.reduce((sum, d) => sum + Number(d.amount_cents || 0), 0);
    const wonDeals = deals.filter((d) => String(d.status || '').toLowerCase() === 'won');
    const wonTotalCents = wonDeals.reduce((sum, d) => sum + Number(d.amount_cents || 0), 0);

    const view = {
      project_id: projectId,
      pipelines: (data.pipelines || []).map((p) => ({
        ...p,
        active: Number(p.id) === Number(data.activePipeline?.id),
        href: `/ros/pipeline?project=${projectId || ''}&pipeline=${p.id}`,
      })),
      active_pipeline: data.activePipeline || null,
      stages,
      deals,
      open_count: openDeals.length,
      open_total_cents: openTotalCents,
      open_total_display: money(openTotalCents),
      won_count: wonDeals.length,
      won_total_cents: wonTotalCents,
      won_total_display: money(wonTotalCents),
    };

    return page(req, reply, 'ros/page-pipeline.ejs', { projectId, view }, view, '/library/app/jobs');
  });
  routes.push('GET /ros/pipeline');

  // ================================================================
  // 3. ESTIMATES & PROPOSALS — /ros/estimates
  // ================================================================
  app.get('/ros/estimates', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawKind = String(req.query?.kind || 'all').trim().toLowerCase();
    const activeKind = ESTIMATE_TABS.some((t) => t.key === rawKind) ? rawKind : 'all';

    const data = store?.listEstimatesData
      ? await store.listEstimatesData({ projectId })
      : { estimates: [], proposals: [], fieldProposals: [], fieldEstimates: [] };

    const allItems = [
      ...(data.estimates || []).map((e) => ({
        id: Number(e.id),
        kind: 'estimate',
        kind_label: 'Estimate',
        number: e.invoice_number || `EST-${e.id}`,
        title: sanitizeContractorCopy(e.title || e.invoice_number || `Estimate #${e.id}`),
        customer_name: sanitizeContractorCopy(e.customer_name || 'Customer'),
        status: e.status || 'draft',
        amount_cents: e.total_cents != null ? Number(e.total_cents) : null,
        amount_display: formatNullHonestMoney(e.total_cents != null ? Number(e.total_cents) : null),
        field_job_id: e.field_job_id ?? null,
        job_href: e.field_job_id ? `/ros/jobs/${encodeURIComponent(String(e.field_job_id))}?project=${projectId || ''}` : null,
        classic_href: `/crm/estimates?project=${projectId || ''}`,
        created_at: e.created_at || null,
      })),
      ...(data.fieldEstimates || []).map((fe) => ({
        id: Number(fe.id),
        kind: 'insurance',
        kind_label: 'Insurance Estimate',
        number: fe.job_code || `CLM-${fe.id}`,
        title: sanitizeContractorCopy(fe.title || fe.name || `Estimate #${fe.id}`),
        customer_name: sanitizeContractorCopy(fe.customer_name || 'Customer'),
        status: fe.status || 'draft',
        amount_cents: fe.rcv_cents != null ? Number(fe.rcv_cents) : null,
        amount_display: formatNullHonestMoney(fe.rcv_cents != null ? Number(fe.rcv_cents) : null),
        field_job_id: fe.job_id ?? null,
        job_href: fe.job_id ? `/ros/jobs/${encodeURIComponent(String(fe.job_id))}?project=${projectId || ''}` : null,
        classic_href: `/field/estimate?project=${projectId || ''}&id=${encodeURIComponent(String(fe.id))}`,
        created_at: fe.created_at || null,
      })),
      ...(data.proposals || []).map((p) => ({
        id: Number(p.id),
        kind: 'proposal',
        kind_label: 'Proposal',
        number: p.invoice_number || `PROP-${p.id}`,
        title: sanitizeContractorCopy(p.title || p.invoice_number || `Proposal #${p.id}`),
        customer_name: sanitizeContractorCopy(p.customer_name || 'Customer'),
        status: p.status || 'draft',
        amount_cents: p.total_cents != null ? Number(p.total_cents) : null,
        amount_display: formatNullHonestMoney(p.total_cents != null ? Number(p.total_cents) : null),
        field_job_id: p.field_job_id ?? null,
        job_href: p.field_job_id ? `/ros/jobs/${encodeURIComponent(String(p.field_job_id))}?project=${projectId || ''}` : null,
        classic_href: `/crm/proposals?project=${projectId || ''}`,
        created_at: p.created_at || null,
      })),
      ...(data.fieldProposals || []).map((fp) => ({
        id: Number(fp.id),
        kind: 'field_proposal',
        kind_label: 'Field Proposal',
        number: fp.job_code || `FP-${fp.id}`,
        title: sanitizeContractorCopy(fp.title || 'Field Proposal'),
        customer_name: sanitizeContractorCopy(fp.customer_name || 'Customer'),
        status: fp.status || 'draft',
        amount_cents: fp.amount_cents != null ? Number(fp.amount_cents) : null,
        amount_display: formatNullHonestMoney(fp.amount_cents != null ? Number(fp.amount_cents) : null),
        field_job_id: fp.job_id ?? null,
        job_href: fp.job_id ? `/ros/jobs/${encodeURIComponent(String(fp.job_id))}?project=${projectId || ''}` : null,
        classic_href: `/field/proposals?project=${projectId || ''}`,
        created_at: fp.created_at || null,
      })),
    ];

    const filtered = activeKind === 'all' ? allItems : allItems.filter((i) => i.kind === activeKind);
    const totalCents = filtered.reduce((sum, i) => sum + Number(i.amount_cents || 0), 0);

    const view = {
      project_id: projectId,
      active_kind: activeKind,
      tabs: ESTIMATE_TABS.map((t) => ({
        ...t,
        active: t.key === activeKind,
        count: t.key === 'all' ? allItems.length : allItems.filter((i) => i.kind === t.key).length,
        href: `/ros/estimates?project=${projectId || ''}&kind=${t.key}`,
      })),
      count: filtered.length,
      total_cents: totalCents,
      total_display: money(totalCents),
      items: filtered,
    };

    return page(req, reply, 'ros/page-estimates.ejs', { projectId, view }, view, '/library/app/jobs');
  });
  routes.push('GET /ros/estimates');

  // ================================================================
  // 4. MESSAGES — /ros/messages (real crm_conversations + crm_messages)
  // ================================================================
  app.get('/ros/messages', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawKind = String(req.query?.kind || '').trim().toLowerCase();
    const activeKind = ['emails', 'texts'].includes(rawKind) ? rawKind : '';
    const selectedId = Number(req.query?.c || 0) || null;
    const searchQuery = String(req.query?.q || '').trim().slice(0, 100);

    const data = store?.getMessagesData
      ? await store.getMessagesData({ projectId, kind: activeKind, conversationId: selectedId, search: searchQuery })
      : { conversations: [], selectedConversation: null, messages: [] };

    const conversations = (data.conversations || []).map((c) => ({
      id: Number(c.id),
      contact_id: c.contact_id != null ? Number(c.contact_id) : null,
      contact_name: sanitizeContractorCopy(c.contact_name || 'Unknown Contact'),
      channel: String(c.channel || 'sms'),
      unread: Boolean(c.unread),
      snippet: sanitizeContractorCopy(c.snippet || c.last_body || ''),
      last_message_at: c.last_message_at || null,
      active: Number(c.id) === Number(data.selectedConversation?.id || selectedId),
      href: `/ros/messages?project=${projectId || ''}${activeKind ? `&kind=${activeKind}` : ''}&c=${c.id}`,
      contact_href: c.contact_id ? `/ros/customers/${encodeURIComponent(String(c.contact_id))}?project=${projectId || ''}` : null,
    }));

    const threadMessages = (data.messages || []).map((m) => ({
      id: Number(m.id),
      direction: m.direction || 'inbound',
      channel: m.channel || 'sms',
      subject: sanitizeContractorCopy(m.subject || ''),
      body: sanitizeContractorCopy(m.body || ''),
      status: m.status || '',
      created_at: m.created_at || null,
    }));

    const view = {
      project_id: projectId,
      active_kind: activeKind,
      search_query: searchQuery,
      tabs: MESSAGE_KINDS.map((t) => ({
        ...t,
        active: t.key === activeKind,
        href: `/ros/messages?project=${projectId || ''}${t.key ? `&kind=${t.key}` : ''}`,
      })),
      count: conversations.length,
      unread_count: conversations.filter((c) => c.unread).length,
      conversations,
      selected_conversation: data.selectedConversation
        ? {
            id: Number(data.selectedConversation.id),
            contact_name: sanitizeContractorCopy(data.selectedConversation.contact_name || 'Unknown Contact'),
            channel: data.selectedConversation.channel || 'sms',
            classic_href: `/crm/conversations?project=${projectId || ''}&c=${data.selectedConversation.id}`,
          }
        : null,
      messages: threadMessages,
      classic_inbox_href: `/crm/conversations?project=${projectId || ''}`,
    };

    return page(req, reply, 'ros/page-messages.ejs', { projectId, view }, view, '/library/app/calls');
  });
  routes.push('GET /ros/messages');

  // ================================================================
  // 5. CUSTOMER DETAIL — /ros/customers/:id
  // ================================================================
  app.get('/ros/customers/:id', async (req, reply) => {
    const projectId = projectIdOf(req);
    const contactId = Number(req.params?.id || 0);
    if (!contactId) {
      return reply.code(404).send({ error: 'Customer not found.' });
    }

    const data = store?.getCustomerDetail
      ? await store.getCustomerDetail({ projectId, contactId })
      : null;

    if (!data || !data.contact) {
      return reply.code(404).send({ error: 'Customer not found.' });
    }

    const jobs = (data.jobs || []).map((j) => ({
      ...j,
      title: sanitizeContractorCopy(j.title || j.job_code || `Job #${j.id}`),
      amount_display: formatNullHonestMoney(j.amount_cents != null ? Number(j.amount_cents) : null),
      href: `/ros/jobs/${encodeURIComponent(String(j.id))}?project=${projectId || ''}`,
    }));

    const invoices = (data.invoices || []).map((i) => ({
      ...i,
      total_display: money(i.total_cents),
      paid_display: money(i.paid_cents),
      balance_display: money(i.balance_cents),
      job_href: i.field_job_id ? `/ros/jobs/${encodeURIComponent(String(i.field_job_id))}?project=${projectId || ''}` : null,
    }));

    const paidTotalCents = invoices.reduce((s, i) => s + Number(i.paid_cents || 0), 0);
    const owedTotalCents = invoices.reduce((s, i) => s + Math.max(0, Number(i.balance_cents || 0)), 0);
    const openJobsCount = jobs.filter((j) => !['paid', 'canceled', 'lost'].includes(String(j.stage || '').toLowerCase())).length;

    const view = {
      project_id: projectId,
      contact: {
        ...data.contact,
        name: sanitizeContractorCopy(data.contact.name || 'Customer'),
        address: sanitizeContractorCopy(data.contact.address || ''),
      },
      summary: {
        paid_total_cents: paidTotalCents,
        paid_total_display: money(paidTotalCents),
        owed_total_cents: owedTotalCents,
        owed_total_display: money(owedTotalCents),
        open_jobs_count: openJobsCount,
        total_jobs_count: jobs.length,
        total_invoices_count: invoices.length,
      },
      jobs,
      invoices,
      classic_href: `/crm/contacts?project=${projectId || ''}&c=${contactId}`,
    };

    return page(req, reply, 'ros/page-customer.ejs', { projectId, view }, view, `/ros/customers?project=${projectId || ''}`);
  });
  routes.push('GET /ros/customers/:id');

  // ================================================================
  // 6. BOOKS / REPORTS — Tax Pack, 1099, EOD (real data reads only)
  // ================================================================
  app.get('/ros/money/tax-pack', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawYear = Number(req.query?.year || new Date().getFullYear());
    const taxYear = Number.isInteger(rawYear) && rawYear >= 2000 && rawYear <= 2100 ? rawYear : new Date().getFullYear();

    const data = store?.getTaxPackData
      ? await store.getTaxPackData(projectId, taxYear)
      : { companyName: '', paidInvoices: [], expenses: [], subPayouts: [], mileageLogs: [], mileageRateCents: null };

    // Null-honest guard: never invent a per-mile rate if the adapter returns null.
    const taxPack = buildTaxPackSummary({
      projectId: projectId || 1,
      taxYear,
      companyName: data.companyName || '',
      paidInvoices: data.paidInvoices || [],
      expenses: data.expenses || [],
      subPayouts: data.subPayouts || [],
      mileageLogs: data.mileageLogs || [],
      mileageRateCents: data.mileageRateCents ?? null,
    });

    const view = { project_id: projectId, tax_year: taxYear, taxPack };
    return page(req, reply, 'ros/page-tax-pack.ejs', { projectId, taxYear, taxPack, view }, view, `/ros/money?project=${projectId || ''}`);
  });
  routes.push('GET /ros/money/tax-pack');

  app.get('/ros/money/1099', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawYear = Number(req.query?.year || new Date().getFullYear());
    const year = Number.isInteger(rawYear) && rawYear >= 2000 && rawYear <= 2100 ? rawYear : new Date().getFullYear();

    const data = store?.get1099Data
      ? await store.get1099Data({ projectId })
      : { vendors: [], payouts: [] };

    const tracker = buildSubcontractor1099ViewModel({
      vendors: data.vendors || [],
      payouts: data.payouts || [],
      projectId,
    });

    const view = { project_id: projectId, year, tracker };
    return page(req, reply, 'ros/page-1099.ejs', { projectId, year, tracker, view }, view, `/ros/money?project=${projectId || ''}`);
  });
  routes.push('GET /ros/money/1099');

  app.get('/ros/money/eod', async (req, reply) => {
    const projectId = projectIdOf(req);
    const rawDate = String(req.query?.date || '').trim();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : new Date().toISOString().slice(0, 10);

    const payments = store?.listPayments
      ? await store.listPayments({ projectId })
      : [];

    const eodSummary = buildEndOfDaySummary({ payments, date, projectId });
    const view = { project_id: projectId, date: eodSummary.date, eodSummary };

    return page(req, reply, 'ros/page-eod-deposit.ejs', { projectId, date: eodSummary.date, eodSummary, view }, view, `/ros/money?project=${projectId || ''}`);
  });
  routes.push('GET /ros/money/eod');

  return { mounted: true, routes };
}

export default registerRosRemainingPagesRoutes;
