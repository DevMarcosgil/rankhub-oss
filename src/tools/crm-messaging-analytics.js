// Messaging analytics page (GHL parity W7.2, GHL-334): /crm/messaging-analytics. Loaded only with CRM_MESSAGING_ANALYTICS
// (src/tools/index.js). Reads our own message rows on GET; no writes, no sends. Numbers and definitions: src/crm/messaging-analytics.js.
import { registerTool } from './registry.js';
import * as dw from '../crm/dashboard-widgets.js';
import * as ma from '../crm/messaging-analytics.js';

const src = () => ({ name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = { state: 'empty', message: 'Create a project first.' };

registerTool('crm/messaging-analytics', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const b = ctx.req.query;
  const win = dw.resolveWindow({ range: b.range, from: b.from, to: b.to });
  const channel = b.channel === 'email' || b.channel === 'sms' ? b.channel : '';
  const rep = await ma.messagingAnalytics(s, win, { channel });
  const vm = {
    state: 'ok', headStyle: 'crm', source: src(),
    computed: 'Counts this project\'s outbound email and text rows in the window, by UTC day. Delivered: email when not bounced, text when the carrier reported it delivered. Error rate = (failed + bounced) / (sent + failed). A text without a carrier report is not counted as delivered.',
  };
  if (!rep.days.length) return { ...vm, state: 'empty', message: 'No email or text was sent in this window.' };
  const t = rep.totals;
  vm.kpis = [
    ...(t.email ? [{ label: 'Emails sent', value: t.email.sent }, { label: 'Email delivery rate', value: t.email.deliveryRate, sub: `${t.email.delivered} delivered` }, { label: 'Email error rate', value: t.email.errorRate, sub: `${t.email.failed} failed, ${t.email.bounced} bounced` }] : []),
    ...(t.sms ? [{ label: 'Texts sent', value: t.sms.sent }, { label: 'Text delivery rate', value: t.sms.deliveryRate, sub: `${t.sms.delivered} reported delivered` }, { label: 'Text error rate', value: t.sms.errorRate, sub: `${t.sms.failed} failed` }] : []),
  ];
  vm.tables = [{
    title: 'By channel and day',
    columns: [{ key: 'day', label: 'Day (UTC)' }, { key: 'label', label: 'Channel' }, { key: 'sent', label: 'Sent', kind: 'int' }, { key: 'delivered', label: 'Delivered', kind: 'int' }, { key: 'deliveryRate', label: 'Delivery rate', align: 'right' }, { key: 'failed', label: 'Failed', kind: 'int' }, { key: 'bounced', label: 'Bounced', kind: 'int' }, { key: 'errorRate', label: 'Error rate', align: 'right' }],
    rows: rep.days.map(({ day, label, sent, delivered, deliveryRate, failed, bounced, errorRate }) => ({ day, label, sent, delivered, deliveryRate, failed, bounced, errorRate })),
  }];
  return vm;
}, { cost: 'local' });
