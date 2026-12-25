// Launchpad (GHL lane batch B9): a setup guide laid out like GoHighLevel's (guide groups on the left, steps with
// progress on the right, an overall progress bar) in our own words. Every check reads real rows for this project;
// nothing is ticked by hand, and reading the page writes nothing.
import { registerTool } from './registry.js';
import { one, q } from '../db.js';
import { ghlSources } from '../crm/ghl-import.js';
import { videosFor } from '../launchpad-video.js';
import { workspaceDisplay } from '../launch/feature-panel.js';
import { orderSteps, playbookFor } from '../crm/launchpad-playbooks.js';

const exists = async (sql, args) => !!(await one(sql, args));

export async function launchpadSteps(scope, { internal = false } = {}) {
  const W = scope.workspaceId; const P = scope.projectId; const pq = `project=${P}`;
  const display = await workspaceDisplay(W);
  const step = (key, title, why, href, done) => ({ key, title, why, href, done: !!done });
  const groups = [
    { key: 'foundation', title: 'Foundational setup', steps: [
      step('project', 'Add a project for each brand', 'Each brand (realty, roofing, repairs, CPS) keeps its own contacts, pipeline and reports.', '/projects/new', true),
      step('google', 'Connect Search Console and GA4', 'Real clicks, impressions and sessions for reports.', `/settings/connectors?${pq}`, await exists('SELECT 1 AS x FROM google_project_targets WHERE workspace_id=? AND project_id=?', [W, P])),
      step('audit', 'Run the first site audit', 'Find broken pages and SEO problems on the website.', `/seo/site-audit?${pq}`, await exists('SELECT 1 AS x FROM crawls WHERE project_id=? LIMIT 1', [P])),
      step('rank', 'Run the first rank check', 'Know where you rank today for the keywords that bring calls.', `/seo/position-tracking?${pq}`, await exists('SELECT 1 AS x FROM rank_runs WHERE project_id=? LIMIT 1', [P])),
      step('ghl', 'Connect GoHighLevel (optional)', 'Import existing pipelines and contacts while you move over.', `/settings/connectors?${pq}`, (await exists("SELECT 1 AS x FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='ghl'", [W, P])) || (internal && ghlSources().length > 0)),
      step('contacts', 'Import or add contacts', 'Bring customers and leads in with a CSV, or add them one by one.', `/crm/contacts?${pq}&import=1`, await exists('SELECT 1 AS x FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
    ] },
    { key: 'sales', title: 'Sales & conversations', steps: [
      step('opportunity', 'Add your first opportunity', 'Track every job or deal by stage.', `/crm/opportunities?${pq}&add=1`, await exists('SELECT 1 AS x FROM crm_opportunities WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('calendar', 'Create a calendar', 'Let customers book inspections or showings online.', `/crm/calendars?${pq}&tab=settings&add=1`, await exists('SELECT 1 AS x FROM crm_calendars WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('snippet', 'Save a reply snippet', 'Answer common questions in one click.', `/crm/conversations?${pq}&tab=snippets`, await exists('SELECT 1 AS x FROM crm_message_templates WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('consent', 'Record consent for texting', 'Texts only go to people who said yes. Email goes to everyone who has not opted out.', `/crm/conversations?${pq}`, await exists('SELECT 1 AS x FROM crm_consent WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('workflow', 'Publish a workflow', 'Follow up automatically when a lead comes in.', `/crm/workflows?${pq}&add=1`, await exists("SELECT 1 AS x FROM crm_workflows WHERE workspace_id=? AND project_id=? AND status='published' LIMIT 1", [W, P])),
      step('reviews', 'Set your review link', 'Ask every finished customer for a review.', `/crm/reputation?${pq}&tab=settings`, await exists("SELECT 1 AS x FROM crm_review_settings WHERE workspace_id=? AND project_id=? AND review_url<>''", [W, P])),
    ] },
    { key: 'website', title: 'Website & monetization', steps: [
      step('form', 'Create a form', 'Turn website visitors into contacts and opportunities.', `/crm/forms?${pq}&add=1`, await exists('SELECT 1 AS x FROM crm_forms WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('link', 'Add a trigger link', 'See who clicks the links in your messages.', `/crm/trigger-links?${pq}&add=1`, await exists('SELECT 1 AS x FROM crm_trigger_links WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('product', 'Add a product or service', 'Build estimates and invoices from your price list.', `/crm/payments?${pq}&tab=products&add=1`, await exists('SELECT 1 AS x FROM crm_products WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      step('business', 'Fill in business details for invoices', 'Your name, address and phone print on every estimate and invoice.', `/crm/payments?${pq}&tab=settings`, await exists("SELECT 1 AS x FROM crm_payment_settings WHERE workspace_id=? AND project_id=? AND business_name<>''", [W, P])),
    ] },
  ];
  // GHL-007..009 (W7.3): channel steps. Behind CRM_LAUNCHPAD_CHANNELS (default off): with the flag off the guide is unchanged.
  if (display.launchpadChannels) {
    groups.push({ key: 'channels', title: 'Payments & channels', steps: [
      step('stripe', 'Connect Stripe to take card payments', 'Customers pay estimates and invoices online once Stripe keys are saved for this brand.', `/crm/payments?${pq}&tab=settings`, await exists("SELECT 1 AS x FROM crm_pay_accounts WHERE workspace_id=? AND project_id=? AND provider='stripe' AND sealed_keys IS NOT NULL", [W, P])),
      step('social', 'Connect the Facebook or Instagram page', 'Posts and messages for this brand go to its own page.', `/settings/connectors?${pq}`, await exists("SELECT 1 AS x FROM project_connections WHERE workspace_id=? AND project_id=? AND kind IN ('meta','instagram')", [W, P])),
      step('domain', 'Verify a sending domain', 'Email goes out from your own domain once its DNS records check out.', `/crm/email-health?${pq}`, await exists("SELECT 1 AS x FROM crm_sending_domains WHERE workspace_id=? AND project_id=? AND status='verified'", [W, P])),
      step('number', 'Add a phone number for calls and texts', 'Customers can call and text the number this brand uses.', `/crm/phone?${pq}`, await exists('SELECT 1 AS x FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? LIMIT 1', [W, P])),
      // GHL-008 (Batch S): claim and optimize the Google Business Profile. gbp_audits is keyed by workspace (cid),
      // not by project, so the check is workspace-wide — the GBP optimizer itself audits per location.
      step('gbp', 'Claim and optimize your Google Business Profile', 'The profile is what the map pack shows; the audit scores it against the 60-rule checklist and drafts the fixes.', `/local/gbp-optimizer?${pq}`, await exists('SELECT 1 AS x FROM gbp_audits WHERE cid=? LIMIT 1', [W])),
    ] });
  }
  // D-A1-152 (Batch S): with CRM_LAUNCHPAD_PLAYBOOKS on, the steps come in the project's trade order (the trade is
  // the project's settings.trade). Groups keep their shape; only the step order inside the flattened guide changes.
  if (display.launchpadPlaybooks) {
    const prow = await one('SELECT settings FROM projects WHERE id=? AND workspace_id=?', [P, W]);
    let trade = ''; try { trade = JSON.parse(prow?.settings || '{}')?.trade || ''; } catch { trade = ''; }
    if (playbookFor(trade)) {
      const flat = orderSteps(groups.flatMap((g) => g.steps), trade);
      const byKey = new Map(flat.map((s) => [s.key, s]));
      for (const g of groups) g.steps = g.steps.map((s) => byKey.get(s.key)).sort((a, b) => flat.indexOf(a) - flat.indexOf(b));
      groups.playbook = playbookFor(trade).label;
    }
  }
  return groups;
}

// GHL-006 (Batch S): the nudge for a CRM page — the unfinished Launchpad step whose own page this is, unless the
// user dismissed it. Pages call this with their step key; dismissal is per user and kept in launchpad_dismissals.
export async function launchpadNudge(scope, userId, stepKey) {
  if (!(await workspaceDisplay(scope.workspaceId)).launchpadNudges || !userId) return null;
  const dismissed = await one('SELECT 1 AS x FROM launchpad_dismissals WHERE workspace_id=? AND project_id=? AND user_id=? AND step_key=?', [scope.workspaceId, scope.projectId, userId, stepKey]);
  if (dismissed) return null;
  const groups = await launchpadSteps(scope);
  for (const g of groups) { const s = g.steps.find((x) => x.key === stepKey); if (s) return s.done ? null : { step: s.key, title: s.title, why: s.why, href: s.href }; }
  return null;
}
export async function dismissLaunchpadNudge(scope, userId, stepKey) {
  if (!(await workspaceDisplay(scope.workspaceId)).launchpadNudges) return { ok: false };
  await q('INSERT IGNORE INTO launchpad_dismissals (workspace_id, project_id, user_id, step_key) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, userId, String(stepKey).slice(0, 60)]);
  return { ok: true };
}
// GHL-010 (Batch S): the mobile-app step of the guide — its prompt shows on the Launchpad until dismissed ('app').
export async function mobileAppPrompt(scope, userId) {
  if (!(await workspaceDisplay(scope.workspaceId)).launchpadNudges || !userId) return null;
  const dismissed = await one("SELECT 1 AS x FROM launchpad_dismissals WHERE workspace_id=? AND project_id=? AND user_id=? AND step_key='app'", [scope.workspaceId, scope.projectId, userId]);
  return dismissed ? null : { title: 'Take RankHub into the field', why: 'The RankHub app captures job photos, scans rooms and works the board from the truck.', dismissKey: 'app' };
}

registerTool('crm/launchpad', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. The setup guide checks one project (brand) at a time.' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id };
  // Batch S: dismissing a nudge (GHL-006) or the mobile-app prompt (GHL-010) is a POST on this page.
  if (ctx.req.method === 'POST' && String(ctx.req.query?.action || '') === 'dismiss-nudge') {
    await dismissLaunchpadNudge(s, ctx.user.id, String(ctx.req.query?.step || ''));
    return { state: 'ok', redirect: `/crm/launchpad?project=${ctx.project.id}`, flash: 'Dismissed. It will not come back for you on this project.' };
  }
  const groups = await launchpadSteps(s, { internal: ctx.workspace?.plan === 'internal' });
  for (const g of groups) { g.done = g.steps.filter((x) => x.done).length; g.total = g.steps.length; g.pct = Math.round((g.done / g.total) * 100); }
  const done = groups.reduce((a, g) => a + g.done, 0); const total = groups.reduce((a, g) => a + g.total, 0);
  const active = groups.find((g) => g.key === ctx.req.query.group) || groups.find((g) => g.done < g.total) || groups[0];
  return {
    state: 'ok', view: 'crm-launchpad',
    head: { title: 'Launchpad', tabs: [], actions: [] },
    kpis: [{ label: 'Setup progress', value: `${Math.round((done / total) * 100)}%`, sub: `${done} of ${total} steps` }],
    source: { name: 'RankHub (checks this project\'s own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { groups, active: active.key, done, total, pct: Math.round((done / total) * 100), videos: await videosFor(s).catch(() => ({})), mobilePrompt: await mobileAppPrompt(s, ctx.user.id).catch(() => null), playbook: groups.playbook || '', canManage: ['owner', 'admin'].includes(ctx.req?.auth?.user?.role) && ctx.req?.auth?.kind === 'session', flash: { message: String(ctx.req?.query?.message || ''), error: String(ctx.req?.query?.error || '') } },
  };
}, { cost: 'local' });
