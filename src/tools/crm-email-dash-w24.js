// GHL parity W2.4 (migration 357): the all-in-one email dashboard and revenue attribution on /crm/email-dashboard. Read only.
// Bulk campaigns, workflow emails, sequences and one-to-one email in one view, with a source filter, a date range, the top emails
// and a CSV download (/crm/export/email-dashboard.csv). The Revenue tab gives each payment to the latest email that touched the contact
// inside the window you choose. A login limited to its own contacts sees only those.
import { registerTool } from './registry.js';
import * as E from '../crm/email-dash-w24.js';

const link = (ctx, extra = {}) => `/crm/email-dashboard?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });

registerTool('crm/email-dashboard', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const tab = q0.tab === 'revenue' ? 'revenue' : 'overview';
  const keep = { ...(q0.from && q0.to ? { from: q0.from, to: q0.to } : q0.days ? { days: q0.days } : {}), ...(q0.source ? { source: q0.source } : {}) };
  let data; let money = null;
  try {
    data = await E.dashboard(s, q0);
    if (tab === 'revenue') money = await E.revenue(s, q0);
  } catch (e) { if (e.crm) return { state: 'ok', view: 'crm-email-dash-w24', statusCode: e.statusCode, flash: e.message, error: e.message, head: { title: 'Email dashboard', tabs: [], actions: [] }, kpis: [], source: { name: 'RankHub CRM (own records)', cost: 0 }, extra: { tab, data: null, money: null, sources: E.SOURCES, ranges: E.RANGES, modes: E.MODES, windows: E.WINDOWS } }; throw e; }
  const t = data.totals;
  return {
    state: 'ok', view: 'crm-email-dash-w24',
    head: { title: 'Email dashboard', tabs: [{ label: 'Overview', href: link(ctx, keep), active: tab === 'overview' }, { label: 'Revenue', href: link(ctx, { ...keep, tab: 'revenue' }), active: tab === 'revenue' }],
      actions: [{ label: 'Download CSV', href: `/crm/export/email-dashboard.csv?${new URLSearchParams({ project: String(ctx.project.id), ...keep })}` }, { label: 'Campaigns', href: `/crm/campaigns?project=${ctx.project.id}` }] },
    kpis: [{ label: 'Emails sent', value: t.sent }, { label: 'Open rate', value: t.open_rate == null ? 'n/a' : `${t.open_rate}%` }, { label: 'Click rate', value: t.click_rate == null ? 'n/a' : `${t.click_rate}%` }, { label: 'Replied', value: t.replied }],
    source: { name: 'RankHub CRM (own records)', cost: 0 },
    extra: { tab, data, money, sources: E.SOURCES, ranges: E.RANGES, modes: E.MODES, windows: E.WINDOWS, sel: { source: data.source, days: data.range.preset || '', from: data.range.preset ? '' : data.range.from, to: data.range.preset ? '' : data.range.to, mode: money?.mode || 'click', window: money?.window_days || 7 } },
  };
}, { cost: 'local' });
