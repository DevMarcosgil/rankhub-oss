// Phone (GHL parity lane 16): numbers, switches, phone menus (IVR), calls and carrier registration status, on /crm/phone.
// Everything is off until CRM_TWILIO_ENABLED=1, the project has a Twilio connection (saved here, sealed) and the workspace's own
// switches are ON. Texts stay drafts and no call is placed while any of those is missing.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { config } from '../config.js';
import { workspaceDisplay } from '../launch/feature-panel.js';
import { saveProjectConnection } from '../connections.js';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import * as P from '../crm/phone/store.js';
import * as C from '../crm/phone/calls.js';
import * as spam from '../crm/phone/spam.js';
import * as W92 from '../crm/phone/w92.js';
import * as BILL from '../crm/phone/billing.js'; // W9.3 GHL-748 / D-A2-074: usage and cost (CRM_PHONE_BILLING)
import * as DNI from '../crm/phone/dni.js'; // W9.3 GHL-750: pool numbers on a website snippet (CRM_PHONE_DNI)
import * as CH from '../crm/phone/call-hours-db.js'; // W9.1 D-A2-016: working hours for inbound calls (CRM_CALL_HOURS)
import * as MSG from '../crm/phone/messaging-report.js'; // W9.1 D-A2-055 / D-A2-054: texts analytics and restriction history (read only)
import * as REC from '../crm/phone/recordings.js'; // lane C GHL-046 / GHL-758: recording player, voicemail boxes
import * as DC from '../crm/phone/dialer-c.js'; // lane C GHL-769 / D-A2-067: dialer outcomes, workflow call tasks, call from my phone
import * as SQ from '../crm/phone/sms-quality.js'; // lane C D-A2-011 / D-A2-053: texting quality levels, daily limit progress and ramp
import * as FN from '../crm/phone/from-number.js'; // lane C D-A2-015 / GHL-753: numbers per user, forward to a team member
import * as SAFE from '../crm/phone/spam-safe.js'; // lane C D-A2-018: spam safe list and repeat-caller rule
import * as CT from '../crm/phone/call-tracking.js'; // Call tracking (CALL_TRACKING): number channels, call-to-job links, the lead-source report
import { listDispositions } from '../crm/calls.js';
import { treeFromSteps, IvrError } from '../crm/phone/ivr.js';
import { REG_KINDS, REG_STATUSES, PER_NUMBER_KINDS } from '../crm/phone/rules.js';

const OWNER = new Set(['save-call-hours', 'save-phone-rates','create-dni-key', 'disable-dni-key', 'save-switches','save-connection', 'buy-number', 'release-number', 'save-registration', 'refresh-registrations', 'search-numbers', 'add-number', 'update-number', 'save-ivr', 'delete-ivr', 'compile-workflow', 'create-pool', 'mark-spam', 'unmark-spam', 'save-call-countries', 'save-sms-quality', 'decide-text-limit', 'add-safe-number', 'remove-safe-number', 'save-repeat-rule', 'set-number-channel', 'link-call-job']); // D-A6-110 (W10.5): owner or admin only; API keys are never admin. Lane C adds the texting levels, the limit decision and the spam safe list and rule
const TABS = [['overview', 'Overview'], ['numbers', 'Numbers'], ['menus', 'Phone menus'], ['calls', 'Calls'], ['dialer', 'Dialer'], ['registration', 'Registration']];
const link = (ctx, extra = {}) => `/crm/phone?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
// Pools for the page. The key's hash never leaves the server; with CRM_PHONE_DNI on, each pool says whether it has a snippet key.
async function poolsOut(s) {
  const pools = await P.listPools(s);
  const keys = config.crm?.phoneDni ? await DNI.keyStatus(s) : null;
  return pools.map((p) => { const o = { ...p }; delete o.dni_key_hash; if (keys) o.has_snippet = keys.get(Number(p.id)) === true; return o; });
}
const DONE = { 'save-call-hours': 'Working hours saved.', 'disable-dni-key': 'Snippet disabled. The website gets no number from it now.', 'save-phone-rates': 'Rates saved. Costs use these rates from now on; nothing was charged.', 'create-dni-key': 'Snippet key created. Copy the snippet now; it is not shown again.', 'save-call-countries': 'Allowed calling countries saved.','save-switches': 'Switches saved.', 'add-number': 'Number added.', 'update-number': 'Number saved.', 'release-number': 'Number released.', 'save-ivr': 'Menu saved.', 'delete-ivr': 'Menu deleted.', 'create-pool': 'Pool created.', 'save-script': 'Script saved.', 'archive-script': 'Script archived.', 'queue': 'Contacts queued.', 'finish-queue': 'Queue updated.', 'save-registration': 'Registration status saved.', 'save-connection': 'Connection saved. The secret is sealed and never shown again.', 'compile-workflow': 'Menu built from the workflow.',
  // Lane C (each action exists only while its flag is on)
  'queue-manual-calls': 'Workflow call tasks queued.', 'log-sim-call': 'Call logged.', 'save-sms-quality': 'Texting levels saved.', 'request-text-limit': 'Request sent to the owner.', 'decide-text-limit': 'Request decided.',
  'add-safe-number': 'Number added to the safe list.', 'remove-safe-number': 'Number removed from the safe list.', 'save-repeat-rule': 'Repeat-caller rule saved.',
  'set-number-channel': 'Channel saved.', 'link-call-job': 'Call link saved.' };
// Lane C: the actions of switched-on features only, so with every lane C flag off the page answers exactly as before.
function laneCActions(s, b, manager) {
  const a = {};
  if (DC.outcomesOn()) { a['finish-queue'] = () => DC.finishWithOutcome(s, b, { manager }); a['queue-manual-calls'] = () => DC.queueManualCalls(s, { manager }); }
  if (DC.outcomesOn()) a.call = async () => { const r = await C.placeCall(s, b); if (r && r.placed && r.session_id) await DC.linkCall(s, b.contact_id, r.session_id); return r; }; // the call is tied to the queue item it was pressed on
  if (DC.simCallOn()) a['log-sim-call'] = () => DC.logSimCall(s, b);
  if (SQ.qualityOn() || SQ.rampOn()) a['save-sms-quality'] = () => SQ.saveSettings(s, b);
  if (SQ.rampOn()) { a['request-text-limit'] = () => SQ.requestRaise(s, b); a['decide-text-limit'] = () => SQ.decideRaise(s, b); }
  if (SAFE.safeListOn()) { a['add-safe-number'] = () => SAFE.addSafe(s, b); a['remove-safe-number'] = () => SAFE.removeSafe(s, b); a['save-repeat-rule'] = () => SAFE.saveRule(s, b); }
  return a;
}
const laneCFlags = display => ({ player: display.callRecordingPlayer, boxes: REC.boxesOn(), outcomes: DC.outcomesOn(), sim: DC.simCallOn(), quality: SQ.qualityOn(), ramp: SQ.rampOn(), fromNumber: FN.fromNumberOn(), ringUser: FN.ringUserOn(), safeList: SAFE.safeListOn(), v2: MSG.analyticsV2On(), visitKeyword: !!config.crm?.callVisitKeyword });

registerTool('crm/phone', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. The phone system belongs to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  // W9.3: the usage tab exists only with CRM_PHONE_BILLING. W9.1: the messaging tab exists only with CRM_SMS_ANALYTICS or CRM_SMS_RESTRICTION_LOG.
  const msgTab = MSG.analyticsOn() || MSG.restrictionLogOn() || SQ.qualityOn() || SQ.rampOn(); // lane C: also with CRM_SMS_QUALITY or CRM_SMS_RAMP
  const tabsNow = [...TABS, ...(config.crm?.phoneBilling ? [['usage', 'Usage and cost']] : []), ...(msgTab ? [['messaging', 'Messaging']] : [])];  const tab = tabsNow.some(([k]) => k === b.tab) ? b.tab : 'overview';
  const vm = { state: 'ok', view: 'crm-phone', headStyle: 'crm', source: { name: 'RankHub CRM (own records); Twilio when connected', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'save-switches': () => P.saveSwitches(s, b),
      'save-call-hours': () => CH.saveHours(s, b), // W9.1 D-A2-016: owner or admin (OWNER)
      'save-connection': async () => {
        const kind = b.kind === 'slack' ? 'slack' : 'twilio';
        const v = kind === 'slack' ? { webhook_url: String(b.webhook_url || '').trim() } : Object.fromEntries(['account_sid', 'auth_token', 'api_key_sid', 'api_key_secret', 'twiml_app_sid', 'messaging_service_sid'].filter((k) => String(b[k] || '').trim()).map((k) => [k, String(b[k]).trim()]));
        if (kind === 'twilio' && (!/^AC[0-9a-f]{32}$/i.test(v.account_sid || '') || !v.auth_token)) fail(400, 'Twilio needs an account SID (AC...) and an auth token');
        if (kind === 'slack' && !/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,120}$/.test(v.webhook_url)) fail(400, 'Paste a Slack incoming-webhook address (https://hooks.slack.com/services/...)');
        await saveProjectConnection(s.workspaceId, s.projectId, kind, v);
        return { saved: true };
      },
      'search-numbers': () => P.searchAvailable(s, b),
      'buy-number': () => P.buyNumber(s, b),
      'add-number': () => P.addNumber(s, b),
      'update-number': () => P.updateNumber(s, b),
      'release-number': () => P.releaseNumber(s, b),
      'create-pool': () => P.createPool(s, b),
      'save-call-countries': () => W92.saveCallCountries(s, b),
      'pool-pick': () => P.numberForVisitor(s, b),
      'save-phone-rates': () => BILL.saveRates(s, b), // W9.3 GHL-748: owner or admin (OWNER)
      'create-dni-key': () => DNI.createSnippet(s, b), // W9.3 GHL-750: owner or admin (OWNER); the key is shown once
      'disable-dni-key': () => DNI.disableSnippet(s, b), // W9.3 GHL-750: owner or admin (OWNER); the snippet stops getting numbers
      'save-ivr': () => P.saveIvr(s, b),
      'delete-ivr': () => P.deleteIvr(s, b),
      'compile-workflow': async () => {
        const w = await one('SELECT id, name, draft_definition FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=?', [Number(b.workflow_id) || 0, s.workspaceId, s.projectId]);
        if (!w) fail(404, 'Workflow not found');
        let tree;
        try { tree = treeFromSteps(JSON.parse(w.draft_definition || '{}').steps); } catch (e) { if (e instanceof IvrError || e instanceof SyntaxError) fail(400, e.message); throw e; }
        return P.saveIvr(s, { name: `From workflow: ${w.name}`.slice(0, 80), tree });
      },
      'save-script': () => P.saveScript(s, b), 'archive-script': () => P.archiveScript(s, b),
      'queue': () => P.queueContacts(s, b), 'finish-queue': () => P.finishQueueItem(s, b),
      'mark-spam': () => spam.markSpam(s, b), 'unmark-spam': () => spam.unmarkSpam(s, b), // D-A6-110 (W10.5)
      'call': () => C.placeCall(s, b),
      'end-call': () => C.endCall(s, b), 'transfer-call': () => C.transferCall(s, b),
      'softphone-token': () => C.softphoneToken(s),
      'save-registration': () => P.saveRegistration(s, b), 'refresh-registrations': () => P.refreshRegistrations(s),
      ...laneCActions(s, b, can(req.auth, 'admin')), // lane C (flags off: none, and finish-queue stays the W9.1 done/skipped)
      ...(CT.on() ? { 'set-number-channel': () => CT.setNumberChannel(s, b), 'link-call-job': () => CT.linkCallToJob(s, b) } : {}), // Call tracking (CALL_TRACKING): absent while the flag is off
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = action === 'finish-queue' && DC.outcomesOn() && vm.result ? `Saved${vm.result.outcome ? `: ${vm.result.outcome}` : ''}.${vm.result.task?.error ? ` The workflow task was not closed: ${vm.result.task.error}` : ''}${vm.result.next ? ` Up next: ${vm.result.next.contact_name}.` : ' The queue is empty.'}`
          : action === 'call' && vm.result && vm.result.placed === false ? `Call not placed: ${vm.result.reason}` : action === 'transfer-call' && vm.result && vm.result.blocked ? `Call not transferred: ${vm.result.reason}` : DONE[action] || 'Done.';
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
    }
  }
  const st = await P.status(s);
  const extra = { tab, status: st, canManage: can(req.auth, 'admin'), operator: !!config.crm?.twilioEnabled, slackEnabled: !!config.crm?.slackEnabled, regKinds: REG_KINDS, regStatuses: REG_STATUSES, perNumber: [...PER_NUMBER_KINDS] };
  if (tab === 'overview') extra.registrations = await P.listRegistrations(s);
  if (['numbers', 'registration', 'menus'].includes(tab)) { extra.numbers = await P.listNumbers(s); extra.menus = await P.listIvr(s); extra.pools = await poolsOut(s); extra.routes = P.ROUTES; }
  if (tab === 'numbers') { extra.poolChanges = config.crm?.phonePoolLog ? await W92.listPoolChanges(s) : []; extra.callCountries = config.crm?.phoneCountryGuard ? await W92.listCallCountries(s) : []; extra.countryOptions = W92.countryOptions(); } // lane C D-A2-068: + the Caribbean +1 countries with CRM_PHONE_NANP_SPLIT
  // W9.1 D-A2-016: working hours per number (CRM_CALL_HOURS). Off = no query and no section.
  if (tab === 'numbers' && CH.hoursOn()) { extra.callHours = await CH.listHours(s); extra.callHoursOn = true; }
  // W9.1 D-A2-055 / D-A2-054: messaging report (read only), owner or admin view for the figures; each part behind its own flag.
  if (tab === 'messaging') {
    const range = MSG.RANGES[b.range] ? b.range : '30d';
    extra.msg = { range, analyticsOn: MSG.analyticsOn(), restrictionOn: MSG.restrictionLogOn() };
    if (MSG.analyticsOn()) extra.msg.analytics = await MSG.messagingAnalytics(s, range);
    if (MSG.restrictionLogOn()) extra.msg.restrictions = await MSG.restrictionHistory(s, range);
    // Lane C: failures by code, texts by number and day bars (D-A2-055); quality level (D-A2-011, read only here: the send gate logs);
    // today's limit, the ramp and ask-to-raise requests (D-A2-053). Each only with its flag.
    if (MSG.analyticsOn() && MSG.analyticsV2On()) { extra.msg.v2 = await MSG.analyticsV2(s, range); extra.msg.bars = MSG.dayBars(extra.msg.analytics.byDay); }
    if (SQ.qualityOn()) extra.msg.quality = await SQ.evaluate(s);
    if (SQ.rampOn()) { extra.msg.limit = await SQ.capProgress(s); extra.msg.raises = await SQ.listRaises(s); }
    if (SQ.qualityOn() || SQ.rampOn()) extra.msg.settings = await SQ.getSettings(s);
  }
  extra.w92 = { routeTwoFactor: !!config.crm?.phoneRouteTwoFactor, countryGuard: !!config.crm?.phoneCountryGuard, callReportV2: !!config.crm?.callReportV2, gbp: !!config.crm?.gbpCallTracking, poolLog: !!config.crm?.phonePoolLog }; // W9.2 flags (all default off)
  if (tab === 'menus') extra.workflows = await q("SELECT id, name FROM crm_workflows WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT 100", [s.workspaceId, s.projectId]);
  if (tab === 'calls') {
    // D-A6-110 (W10.5): with CRM_SPAM_CALLERS off the mark table is never queried (migration 402 may not be applied).
    const rep = await P.callReport(s, { range: b.range, viewer: { manager: extra.canManage, userId: s.userId } });
    const on = spam.spamOn();
    extra.report = { ...rep, spamOn: on, marked: on ? await spam.markedAmong(s, rep.calls.map(c => c.peer)) : new Set(), rejected: on ? await spam.listRejected(s) : [] };
    // Lane C D-A2-018: the safe list and the repeat-caller rule (CRM_SPAM_SAFE_LIST with CRM_SPAM_CALLERS). GHL-758: voicemail boxes.
    if (SAFE.safeListOn()) { extra.report.safe = await SAFE.listSafe(s); extra.report.safeSet = new Set(extra.report.safe.map((r) => r.e164)); extra.report.repeatRule = await SAFE.getRule(s); }
    if (REC.boxesOn()) {
      const box = REC.boxFor(b.box, { manager: extra.canManage, userId: s.userId });
      extra.voicemail = { box, mine: box.kind === 'user' && box.userId === Number(s.userId), items: await REC.voicemailBox(s, box), owners: extra.canManage ? await REC.boxOwners(s) : [] };
    }
  }
  if (tab === 'dialer') {
    extra.queue = await P.dialQueue(s); extra.scripts = await P.listScripts(s);
    // Lane C GHL-769 / D-A2-067: workflow task scripts, the contact's tel: number, call outcomes and the latest finished items.
    if (DC.outcomesOn() || DC.simCallOn()) { extra.queue = await DC.queueView(s, extra.queue); extra.dispositions = await listDispositions(s); }
    if (DC.outcomesOn()) extra.recentOutcomes = await DC.recentOutcomes(s);
  }
  // Lane C D-A2-015 / GHL-758 / GHL-753: who a number belongs to, and forwarding to a team member's profile phone.
  if (tab === 'numbers' && (FN.fromNumberOn() || FN.boxesOn() || FN.ringUserOn())) extra.team = await FN.teamFor(s, { showPhone: extra.canManage });
  const lc = laneCFlags(await workspaceDisplay(s.workspaceId));
  if (Object.values(lc).some(Boolean)) extra.laneC = lc; // absent with every lane C flag off, so the page data is as before
  if (tab === 'registration') extra.registrations = await P.listRegistrations(s);
  // W9.3 GHL-748 / D-A2-074: money. Only an owner or admin gets the figures, and the CSV (vm.tables: [by day, transactions]).
  if (tab === 'usage') {
    if (extra.canManage) { extra.usage = await BILL.usage(s, b.range); vm.tables = BILL.tables(extra.usage); extra.range = extra.usage.range; } else extra.usage = null;
  }
  if (config.crm?.phoneDni) extra.dniOn = true; // W9.3 GHL-750: the pool snippet controls on the Numbers tab (absent with the flag off, as on main)
  // Call tracking (CALL_TRACKING): the channel choices on the Numbers tab, and the lead-source report on the Calls
  // tab (calls -> contacts -> jobs -> invoice value per channel, plus the unlinked unknown callers). Absent off.
  if (CT.on()) {
    extra.callTrackingChannels = CT.CHANNELS;
    if (tab === 'calls') extra.report.tracking = await CT.leadSourceReport(s, { range: b.range });
  }
  vm.kpis = [
    { label: 'Numbers', value: st.numbers }, { label: 'Texts', value: st.channels.sms.on ? 'Live' : 'Drafts only' }, { label: 'Calls', value: st.channels.call.on ? 'Live' : 'Off' },
  ];
  vm.head = {
    title: 'Phone',
    tabs: tabsNow.map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k })),
    actions: [],
  };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
