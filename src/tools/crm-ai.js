// AI Employee (GHL parity wave 2, lane 14). One page, laid out in tabs: Plan and usage | Knowledge base | Conversation AI |
// Agent Studio | Voice AI | Reviews AI | Ask AI | AI Studio | Workflow AI. Everything here is off until an owner or admin turns AI
// Employee on, nothing it writes is sent or published without a person or the normal send rules, and every model call is metered
// per workspace (src/ai/llm.js). Members can ask, draft and test; owners and admins change settings, bots, agents and voice.
import { registerTool } from './registry.js';
import { config } from '../config.js';
import { can } from '../security.js';
import { q } from '../db.js';
import * as team from '../field/team.js';
import * as llm from '../ai/llm.js';
import * as kb from '../ai/knowledge.js';
import * as bot from '../ai/conversation-ai.js';
import * as agents from '../ai/agents.js';
import * as voice from '../ai/voice.js';
import * as rev from '../ai/reviews-ai.js';
import * as contactAi from '../crm/contact-ai-actions.js'; // KW Wave 3 F12: the contact-record action list
import * as ask from '../ai/ask.js';
import * as studio from '../ai/studio.js';
import * as wfai from '../ai/workflow-builder-ai.js';
import * as wf from '../crm/workflows.js';

const TABS = [['plan', 'Plan and usage'], ['knowledge', 'Knowledge base'], ['conversation', 'Conversation AI'], ['agents', 'Agent Studio'], ['voice', 'Voice AI'], ['reviews', 'Reviews AI'], ['ask', 'Ask AI'], ['studio', 'AI Studio'], ['workflow', 'Workflow AI']];
const link = (ctx, extra = {}) => `/crm/ai-employee?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const ADMIN = new Set([
  'save-settings', 'kb-add-doc', 'kb-add-faq', 'kb-add-url', 'kb-crawl', 'kb-refresh', 'kb-toggle', 'kb-remove', 'kb-resolve-gap',
  'bot-save', 'bot-template', 'bot-guided', 'bot-optimize', 'bot-pause', 'bot-dismiss', 'bot-retry', 'bot-run-now',
  'agent-save', 'agent-publish', 'agent-archive', 'voice-save', 'voice-deploy', 'voice-archive', 'voice-call', 'voice-transfer', 'reviews-save', 'wf-build',
]);
const DONE = {
  'save-settings': 'AI Employee settings saved.', 'kb-add-doc': 'Document added to the knowledge base.', 'kb-add-faq': 'Question and answer added.', 'kb-add-url': 'Page read and added.', 'kb-crawl': 'Site read. See what was added below.',
  'kb-refresh': 'Page fetched again.', 'kb-toggle': 'Knowledge item updated.', 'kb-remove': 'Knowledge item removed.', 'kb-resolve-gap': 'Marked as answered.',
  'bot-save': 'Conversation AI saved.', 'bot-pause': 'Bot status for that conversation saved.', 'bot-dismiss': 'Suggestion dismissed.', 'bot-retry': 'It will be tried again on the next pass.',
  'agent-save': 'Agent saved. Test it, then publish.', 'agent-publish': 'Agent status updated.', 'agent-archive': 'Agent archived.', 'voice-save': 'Voice agent saved.', 'voice-archive': 'Voice agent archived.',
  'reviews-save': 'Reviews AI settings saved.', 'studio-delete': 'Draft deleted.',
};

async function lookups(s) {
  const calendars = await q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name LIMIT 100', [s.workspaceId, s.projectId]);
  const endpoints = await q('SELECT id, url FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY id LIMIT 50', [s.workspaceId, s.projectId]).catch(() => []);
  return { calendars, endpoints: endpoints.map((e) => { let host = ''; try { host = new URL(e.url).host; } catch { host = 'endpoint'; } return { id: e.id, host }; }) };
}

registerTool('crm/ai-employee', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. AI Employee belongs to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const tab = TABS.some(([k]) => k === b.tab) ? b.tab : 'plan';
  const isAdmin = can(req.auth, 'admin');
  const labels = config.aiWorkspaceCaps ? {
    capped:'Lower monthly limit', pay_per_use:'Plan limits', unlimited:'Plan limits without a custom cap',
  } : llm.PLAN_LABELS;
  const vm = { state: 'ok', view: 'crm-ai', headStyle: 'crm', source: { name: 'RankHub (own records; the model only runs when AI Employee is on and a person or a rule asks)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const extra = { tab, canManage: isAdmin, saved: b.saved || '', result: null, contactActions: contactAi.ACTIONS }; // F12: contact-actions read — the action list lives on the contact record (crm/contacts)

  if (req.method === 'POST') {
    const action = String(b.action || '');
    // An unticked checkbox sends nothing; a form lists its checkboxes in _cb so a missing one means "off".
    for (const k of String(b._cb || '').split(',')) if (/^[a-z_]{1,30}$/.test(k) && b[k] === undefined) b[k] = '0';
    const moneyOk = await team.can(s, 'money.view');
    const actions = {
      'save-settings': () => llm.saveAiSettings(s, b),
      'kb-add-doc': () => kb.addDocument(s, b), 'kb-add-faq': () => kb.addFaq(s, b), 'kb-add-url': () => kb.addUrl(s, b), 'kb-crawl': () => kb.crawlSite(s, b),
      'kb-refresh': () => kb.refreshSource(s, b), 'kb-toggle': () => kb.setSourceEnabled(s, b), 'kb-remove': () => kb.removeSource(s, b), 'kb-resolve-gap': () => kb.resolveGap(s, b),
      'bot-save': () => bot.saveBot(s, b),
      'bot-template': async () => bot.applyTemplate(b.template_key),
      'bot-guided': async () => ({ instructions: bot.guidedInstructions(b) }),
      'bot-optimize': () => bot.optimizePrompt(s, b),
      'bot-pause': () => bot.setThreadPaused(s, b), 'bot-dismiss': () => bot.dismissSuggestion(s, b), 'bot-retry': () => bot.retrySuggestion(s, b),
      'bot-run-now': async () => { const c = await bot.getBot(s); const cand = await bot.candidates({ ...c, workspace_id: s.workspaceId, project_id: s.projectId }); let n = 0; for (const id of cand.replies) { const r = await bot.handleConversation(s, id, { kind: 'reply' }); if (r.handled) n++; } for (const id of cand.followups) { const r = await bot.handleConversation(s, id, { kind: 'followup' }); if (r.handled) n++; } return { handled: n }; },
      'agent-save': () => agents.saveAgent(s, b),
      'agent-test': () => agents.runAgent(s, b.agent_id, { input: b.input, trigger: 'test' }),
      'agent-run': () => agents.runAgent(s, b.agent_id, { input: b.input, contactId: b.contact_id || null, trigger: 'manual' }),
      'agent-publish': () => agents.publishAgent(s, b), 'agent-archive': () => agents.archiveAgent(s, b),
      'voice-save': () => voice.saveVoiceAgent(s, b), 'voice-test': () => voice.testVoiceAgent(s, b), 'voice-deploy': () => voice.deployVoiceAgent(s, b, req.auth),
      'voice-archive': () => voice.archiveVoiceAgent(s, b), 'voice-call': () => voice.placeOutboundCall(s, b), 'voice-transfer': () => voice.transferCall(s, b),
      'reviews-save': async () => { const r = await rev.saveReviewSettings(s, b); if (r.enabled) await bot.ensureTickJob(); return r; },
      'reviews-draft': () => rev.draftReply(s, b.review_id, { force: ['1', 'true', 'on'].includes(b.force) }),
      'reviews-summary': () => rev.summarizeReviews(s, { days: b.days }),
      'ask': () => ask.askWorkspace(s, b.question, { moneyOk }),
      'dash-summary': () => ask.dashboardSummary(s, { range: b.range || '6m', moneyOk }),
      'studio-generate': () => studio.generate(s, b), 'studio-delete': () => studio.deleteDraft(s, b),
      'wf-build': () => wfai.buildWorkflow(s, b), 'wf-explain': () => wfai.explainWorkflow(s, b),
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if ((ADMIN.has(action)) && !isAdmin) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try {
        vm.result = await actions[action]();
        if (action === 'bot-save' && vm.result.enabled) await bot.ensureTickJob();
        if (DONE[action]) { vm.flash = DONE[action]; vm.redirect = link(ctx, { tab, saved: action }); } else { extra.result = { action, data: vm.result }; }
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
    }
  }

  const settings = await llm.aiSettings(s.workspaceId);
  extra.settings = settings;
  extra.tabs = TABS;
  const pageMonth = /^\d{4}-\d{2}$/.test(String(b.month || '')) ? b.month : '';
  const usage = await llm.usageReport(s, pageMonth);
  vm.kpis = [
    { label: 'AI Employee', value: settings.enabled ? 'On' : 'Off', sub: settings.enabled ? labels[settings.plan] : 'Turn on under Plan and usage' },
    { label: 'This month', value: `$${(usage.cost_micro / 1e6).toFixed(2)}`, sub: `${usage.calls} model calls, metered per workspace` },
    { label: 'Model vendor', value: llm.PROVIDER_LABELS[settings.provider], sub: llm.aiDeps.providerConfigured(settings.provider) ? 'Connected' : 'Key not set on the server' },
  ];
  const lk = await lookups(s);
  extra.lookups = lk;
  if (tab === 'plan') {
    if (config.aiWorkspaceCaps) extra.workspaceCaps = true;
    extra.usage = usage; extra.providers = llm.providerStatus(); extra.voice = voice.voiceStatus(); extra.plans = llm.PLANS.map((k) => [k, labels[k]]);
    extra.lastSummary = await ask.lastDashboardSummary(s, { moneyOk: await team.can(s, 'money.view') });
  } else if (tab === 'knowledge') {
    extra.sources = await kb.listSources(s); extra.stats = await kb.knowledgeStats(s); extra.gaps = await kb.gaps(s);
    extra.testerQuery = String(b.kb_q || '').slice(0, 300);
    if (extra.testerQuery) extra.tester = await kb.search(s, extra.testerQuery, { limit: 5, origin: 'tester' });
  } else if (tab === 'conversation') {
    extra.bot = await bot.getBot(s); extra.templates = bot.FLOW_TEMPLATES; extra.activity = await bot.recentActivity(s);
    if (req.method === 'POST' && ['bot-template', 'bot-guided', 'bot-optimize'].includes(String(b.action)) && vm.result && !vm.error) extra.bot = { ...extra.bot, ...vm.result };
  } else if (tab === 'agents') {
    extra.agents = await agents.listAgents(s); extra.actions = agents.actionsCatalog(); extra.maxSteps = agents.MAX_STEPS;
    extra.editing = b.agent ? extra.agents.find((a) => String(a.id) === String(b.agent)) || null : null;
    extra.runs = extra.editing ? await agents.listRuns(s, extra.editing.id) : [];
  } else if (tab === 'voice') {
    extra.voice = voice.voiceStatus(); extra.voiceAgents = await voice.listVoiceAgents(s); extra.calls = await voice.listCalls(s); extra.speechModes = voice.SPEECH_MODES;
    if (extra.voice.adapter === 'Twilio inbound') extra.bridge = await (await import('../ai/twilio-voice.js')).bridgePanel(s, req.auth, extra.voiceAgents);
  } else if (tab === 'reviews') {
    extra.reviewSettings = await rev.reviewSettings(s); extra.reviews = await rev.reviewsNeedingReply(s); extra.summaries = await rev.listSummaries(s); extra.tones = rev.TONES;
  } else if (tab === 'studio') {
    extra.kinds = Object.entries(studio.KINDS).map(([k, v]) => [k, v.label]); extra.tones = studio.TONES; extra.drafts = await studio.listDrafts(s, { kind: b.kind });
  } else if (tab === 'workflow') {
    extra.workflows = (await wf.listWorkflows(s)).map((w) => ({ id: w.id, name: w.name, status: w.status }));
    extra.stepTypes = [...(await import('../ai/workflow-ai.js')).AI_STEP_TYPES];
  }
  vm.head = {
    title: 'AI Employee',
    tabs: TABS.map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k })),
    actions: [{ label: 'Open Conversations', href: `/crm/conversations?project=${ctx.project.id}`, primary: false }],
  };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
