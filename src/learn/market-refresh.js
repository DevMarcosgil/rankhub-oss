// The market game only reads saved evidence. This separate owner action queues
// ordinary SEO work. It never starts a game, calls a provider or grants consent.
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { enqueue } from '../jobs.js';
import { fail } from '../crm/store.js';
import { decode, marketDomain, monthKey } from '../seo/market-evidence.js';
import { canRender, marketJobKey, RENDER_CAP } from '../seo/market-history.js';

const option = (available, message) => ({ available, message });
const disabled = (message, month, revision = 0) => ({
  available:false, message, month, revision, watchStamp:'', domains:[], renderDomains:[],
  sitemaps:option(false,message), monthly:option(false,message),
});

async function ownerSchedule({ workspaceId:w, projectId:p, userId:u, role, canManageTeam }) {
  if (role !== 'owner' || canManageTeam !== true || ![w,p,u].every(id => Number.isSafeInteger(id) && id > 0))
    fail(403,'Sign in as the business owner.');
  const row = await one(`SELECT p.id, u.id AS actor, s.owner_id, s.enabled, s.revision, s.render_domains
    FROM projects p JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    LEFT JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=? AND m.role='owner'
    LEFT JOIN users u ON u.id=m.user_id AND u.workspace_id=w.id AND u.role='owner' AND u.deactivated_at IS NULL
    LEFT JOIN market_schedules s ON s.workspace_id=w.id AND s.project_id=p.id
    WHERE p.workspace_id=? AND p.id=?`, [u,w,p]);
  if (!row) fail(404,'Business not found.');
  if (!row.actor) fail(403,'Active owner access required.');
  if (!(await appsFor(w)).has('seo')) fail(403,'Enable SEO to refresh market evidence.');
  return row;
}

async function sitemapOption(w,p) {
  // The simple measurement flow also queues a project-wide scan with a
  // different key. Show it rather than queueing another read of the same sites.
  const job = await one(`SELECT state, updated_at FROM jobs WHERE workspace_id=? AND type='competitor_sitemaps'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.projectId'))=?
    ORDER BY state IN ('queued','running') DESC, id DESC LIMIT 1`, [w,String(p)]);
  if (['queued','running'].includes(job?.state))
    return option(false,'The sitemap check is '+job.state+'. Reload to check progress.');
  let last = '';
  if (job?.state === 'done') last = 'Last check finished on '+job.updated_at.toISOString().slice(0,10)+' UTC. ';
  if (job?.state === 'failed') last = 'The last check failed. Review the watchlist before retrying. ';
  return option(true,last+'Read public sitemaps for the full watchlist once. No paid search or Firecrawl calls.');
}

async function monthlyOption(w,p,schedule,month,domains,approved) {
  if (!schedule.enabled) return option(false,'Monthly reports are paused or have no schedule. Review Market reports first.');
  if (schedule.owner_id !== schedule.actor) return option(false,'Review the report schedule with its owner first.');
  if (await one('SELECT report_month FROM market_reports WHERE workspace_id=? AND project_id=? AND report_month=?',[w,p,month]))
    return option(false,'The '+month+' report is already saved. A refresh cannot replace it.');
  const prior = await one(`SELECT state FROM jobs WHERE workspace_id=? AND type='market_month'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.key'))=? ORDER BY id DESC LIMIT 1`,
    [w,marketJobKey(w,p,month,schedule.revision)]);
  if (['queued','running'].includes(prior?.state))
    return option(false,'The '+month+' report is '+prior.state+'. Reload to check progress.');
  // Match the scheduler's terminal-state guard. No fresh retry budget here.
  if (prior) return option(false,'The last report attempt ended without a saved report. Review the schedule before retrying.');
  if (!Array.isArray(approved) || approved.length > RENDER_CAP || new Set(approved).size !== approved.length ||
      approved.some(domain => !domains.includes(domain)))
    return option(false,'The approved sites no longer match the watchlist. Review the report schedule.');
  if (approved.length && !await canRender(w,p))
    return option(false,'Firecrawl is unavailable for the approved sites. Review the report schedule.');
  return option(true,'Prepare the '+month+' report from saved search data.'+(approved.length
    ? ' Approved homepage captures may use Firecrawl credits within the existing monthly limit of '+RENDER_CAP+'.'
    : ' No paid searches or homepage captures.'));
}

export async function refreshStatus(scope) {
  const month = monthKey(new Date(),-1);
  const schedule = await ownerSchedule(scope || {});
  const revision = schedule.revision ?? 0;
  if (process.env.MARKET_PRACTICE_OFFLINE === '1' || !config.rosFullSuite.enabled)
    return disabled('Refresh is offline. You can still practice with saved evidence.',month,revision);
  const {workspaceId:w, projectId:p} = scope;
  // The sitemap worker reads every entry at execution. Do not offer a partial
  // preview that hides invalid hosts or entries beyond the market report cap.
  const rows = await q(`SELECT c.id,c.domain FROM competitor_watch c JOIN projects p ON p.id=c.project_id
    WHERE p.workspace_id=? AND p.id=? ORDER BY c.domain LIMIT 101`, [w,p]);
  if (!rows.length) return disabled('Add a public competitor site to your watchlist to refresh evidence.',month,revision);
  if (rows.length > 100 || rows.some(r => !marketDomain(r.domain)))
    return disabled('Review the watchlist first. Choose up to 100 public domains.',month,revision);
  const domains = rows.map(r => r.domain);
  const approved = decode(schedule.render_domains) ?? [];
  const [sitemaps, monthly] = await Promise.all([
    sitemapOption(w,p), monthlyOption(w,p,schedule,month,domains.map(marketDomain),approved),
  ]);
  const watchStamp = createHash('sha256').update(JSON.stringify([w,p,schedule.actor,rows])).digest('hex');
  return {
    available:sitemaps.available || monthly.available,
    message:'Refresh is optional. Reload after processing to use new evidence in a new game. Saved games stay unchanged.',
    month, revision, watchStamp, domains, sitemaps, monthly,
    renderDomains:monthly.available ? approved : [],
  };
}

export async function requestRefresh(scope, body, queue = enqueue) {
  const source = body?.source;
  if (!['sitemaps','monthly'].includes(source)) fail(400,'Choose a sitemap check or a monthly report.');
  if (body.confirm !== 'yes') fail(400,'Confirm this refresh before continuing.');
  const status = await refreshStatus(scope);
  if (!status.watchStamp) fail(409,status.message);
  if (body.revision !== status.revision && body.revision !== String(status.revision))
    fail(409,'The schedule changed. Reload and review it again.');
  if (body.watchStamp !== status.watchStamp) fail(409,'The watchlist changed. Reload and review the sites again.');
  const monthly = source === 'monthly';
  if (monthly && body.month !== status.month) fail(409,'A new month has closed. Reload and review the report period.');
  if (!status[source].available) fail(409,status[source].message);
  if (monthly && status.renderDomains.length && body.firecrawl !== 'yes')
    fail(400,'Confirm Firecrawl usage for the approved sites separately.');
  const {workspaceId,projectId} = scope;
  // Use the standard queue keys so scheduled and manual requests coalesce.
  // The monthly worker rechecks schedule revision, owner, month, watchlist,
  // provider controls and reserved slots before making any paid request.
  const {month,revision} = status;
  const payload = monthly
    ? {key:marketJobKey(workspaceId,projectId,month,revision),projectId,month,revision}
    : {key:'competitor-sitemaps:'+projectId,projectId,once:true};
  const jobId = await queue(monthly ? 'market_month' : 'competitor_sitemaps', payload, {workspaceId,dedupe:true});
  return {source,jobId,message:(monthly ? 'Monthly report' : 'Sitemap check')+' queued. Reload to check progress.'};
}
