import { q, one, getPool } from '../db.js';
import { experimentReminder } from '../learn/resume.js';
import { learnLinks } from '../ros/learn-links.js';
import { classicToday } from '../ui/classic-today.js';
import { config } from '../config.js';
import { loadHomeCenterData, loadTodayCenterData } from '../ros/home-center.js';
import { buildClassicHomeModel } from '../ui/classic-home.js';
import { findTool, findToolkit } from '../ia.js';
import { onboarding, registerContractorSetup } from './contractor-setup.js';
import { resolveView as resolveUiView } from '../ui/library.js'; // App Library Phase 1
import { planFor, withinCap } from '../plans.js';
import { ownedProject, saveProjectConnection, connectionFor } from '../connections.js';
import { currentContext, withContext } from '../context.js';
import { enqueue } from '../jobs.js';
import { safeFetch, isPublicAddress } from '../util/safe-fetch.js';
import { toCsv } from '../util/csv.js';
import net from 'node:net';
// ---- r13-seo ----
import crypto from 'node:crypto';
import { prePublishQA } from '../harvest/qa.js';
import { projectFor } from '../harvest/qa-db.js';
import { draftPayload, draftSha, receiptView, checkReceipt } from '../integrations/wordpress-receipt.js';
import { docToHtmlFile, docToDocx, exportName, googleDocContent } from '../tools/content-export.js';
import { PUBLISH_KINDS } from '../tools/content.js';
import * as google from '../integrations/google.js';
// ---- end r13-seo ----

export const saasDeps = { wordpressFetch: safeFetch };
// ---- r13-seo ----
// The one WordPress write RankHub makes: POST /wp-json/wp/v2/posts with status 'draft', hard-coded (never publish),
// through the SSRF-safe fetcher. The client (src/integrations/wordpress.js) owns the honesty rules since the
// 2026-11-30 Fix-it lane: redirects are reported, never followed into a GET; a refusal surfaces WordPress's own
// error code/message; and a create counts only after the draft reads back from WordPress with the same ID and
// status 'draft'. Before that fix this call used redirect:'error' (any 3xx became a bare "Redirect limit
// exceeded") and both routes swallowed the error in an empty catch, so sends reported "already sent" for
// drafts that never existed and no failure was ever recorded.
import { createDraft as wpCreateDraft } from '../integrations/wordpress.js';
export async function createWordPressDraft(c, { title, content, excerpt }) {
  return wpCreateDraft(c, { title, content, excerpt }, (url, opts) => saasDeps.wordpressFetch(url, opts));
}
// ---- end r13-seo ----
const json = v => typeof v === 'string' ? JSON.parse(v || '{}') : v || {};
const bad = message => Object.assign(new Error(message), { statusCode: 400 });
export function webUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw bad('Enter a public website address'); }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (url.port && !['80', '443'].includes(url.port)) ||
      !hostname.includes('.') || hostname.endsWith('.local') ||
      (net.isIP(hostname) && !isPublicAddress(hostname))) throw bad('Enter a public website address');
  return url;
}

export default async function saasRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.redirect('/login'); };
  const manage = async (req, reply) => {
    if (!req.auth) return reply.redirect('/login');
    if (!['owner', 'admin'].includes(req.auth.user.role) || req.auth.viaApiKey || req.headers.authorization) return reply.code(403).send('A workspace owner or admin must sign in to manage connections.');
  };
  async function data(req, title) {
    const projects = await q('SELECT * FROM projects WHERE workspace_id=? ORDER BY id', [req.auth.workspace.id]);
    const project = projects.find(p => p.id === currentContext().projectId) || projects[0] || null;
    return { title, auth: req.auth, projects, project, embed: false, settings: json(project?.settings) };
  }
  app.get('/overview', { preHandler: auth }, async (req, reply) => {
    // App Library Phase 1: in App View the home is the library, not the classic overview.
    if (resolveUiView(req.uiPrefs, req.uiLibraryMode) === 'app') return reply.redirect('/library');
    const d = await data(req, 'Overview'); const wid = req.auth.workspace.id;
    d.portfolio = await q(`SELECT p.id,p.name,p.domain,
      (SELECT health_score FROM crawls c WHERE c.project_id=p.id AND c.state='done' ORDER BY c.id DESC LIMIT 1) health,
      (SELECT MAX(checked_at) FROM rank_runs r WHERE r.project_id=p.id) last_rank,
      (SELECT COUNT(*) FROM customer_actions a WHERE a.project_id=p.id AND a.workspace_id=p.workspace_id AND a.status NOT IN ('done','skipped')) open_actions
      FROM projects p WHERE p.workspace_id=? ORDER BY p.id`, [wid]);
    d.actions = await q('SELECT a.*,p.name project_name FROM customer_actions a JOIN projects p ON p.id=a.project_id AND p.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.status NOT IN ("done","skipped") ORDER BY FIELD(a.priority,"high","medium","low"),a.created_at LIMIT 5', [wid]);
    d.jobs = await q('SELECT id,type,state,last_error,updated_at FROM jobs WHERE workspace_id=? ORDER BY id DESC LIMIT 8', [wid]);
    d.suggestions = d.project ? await q('SELECT rule_id,severity,COUNT(*) affected,MIN(url) source_url FROM crawl_issues WHERE crawl_id=(SELECT id FROM crawls WHERE project_id=? AND state="done" ORDER BY id DESC LIMIT 1) GROUP BY rule_id,severity ORDER BY FIELD(severity,"error","warning","notice"),affected DESC LIMIT 3', [d.project.id]) : [];
    // Briefing aside (UI redesign 2026-10-18): "Next moves" are the same open Actions rows the page already lists, Advanced mode only.
    // Nothing is invented: the title, the saved details and the priority come straight from customer_actions.
    // The number marks the action done (POST /actions/:id, keeping its assignee); Sources name where this page's figures come from,
    // listed only when the page shows a figure from that source.
    if (req.auth.user.ui_mode === 'advanced') {
      const sources = [];
      if (d.portfolio.some((p) => p.health != null)) sources.push({ text: 'Website health: the latest completed site audit (RankHub crawler).', href: '/seo/site-audit' });
      if (d.portfolio.some((p) => p.last_rank)) sources.push({ text: 'Last rank check: the newest saved keyword ranking run.', href: '/seo/position-tracking' });
      if (d.actions.length) sources.push({ text: 'Next moves and open actions: the Actions saved in this workspace.', href: '/actions' });
      if (d.actions.length || sources.length) d.aside = {
        moves: d.actions.slice(0, 3).map((a) => ({ id: a.id, assignedUserId: a.assigned_user_id || '', back: '/overview', title: a.title, why: a.details ? String(a.details).replace(/\s+/g, ' ').slice(0, 140) : (a.project_name || ''), effort: a.priority ? `${a.priority} priority` : '', href: '/actions', linkLabel: 'Actions' })),
        openCount: d.portfolio.reduce((n, p) => n + Number(p.open_actions || 0), 0),
        sources,
      };
    }
    // Day 1 (Dec 20, 2026): setup banner + CTA on the Classic home. Shows the
    // wizard's next step until setup is finished or dismissed; a workspace with
    // no business yet gets the plain start CTA. Fails soft -- Overview must
    // never break over setup state.
    d.setupBanner = null; d.setupCta = false;
    try {
      const { getWizard, setupBanner } = await import('../saas/onboarding-wizard.js');
      if (!d.portfolio.length) d.setupCta = true;
      else if (d.project?.id) {
        const wiz = await getWizard({ workspaceId: wid, projectId: d.project.id });
        if (wiz) d.setupBanner = setupBanner(wiz); else d.setupCta = true;
      }
    } catch { /* setup banner is best-effort */ }
    const current = d.portfolio.find(p => Number(p.id) === Number(d.project?.id));
    d.today = await classicToday(req, current, current?.open_actions).catch(() => {
      req.log.warn('Overview daily metrics unavailable');
      return null;
    });
    if (current && learnLinks(req, current.id).marketHref) {
      const { websitePulse } = await import('../seo/website-actions.js');
      d.websitePulse = await websitePulse({workspaceId:wid,projectId:current.id});
      d.pilotReminder = await experimentReminder({workspaceId:wid, projectId:current.id, userId:req.auth.user.id})
        .catch(() => { req.log.warn('Experiment reminder unavailable'); return null; });
    }
    // Classic Home business center (2026-12-20 redesign, CLASSIC_HOME_CENTER):
    // the same home-center data module as the ROS Home, presented for desk
    // work in the Classic chrome. Flag off → the shipped overview below,
    // untouched. Feature availability for the directory groups comes from
    // the live ia registry + config, so a flag-off surface never gets a link.
    if (config.classicHomeCenter && d.project) {
      const toolkitHas = (key) => { const tk = findToolkit(key); return !!tk && tk.sections.some((s) => s.tools.length); };
      const features = {
        store: config.merchEnabled === true,
        office: !!findTool('office', 'documents'),
        harness: toolkitHas('harness'),
        netlife: config.netlife?.enabled === true || toolkitHas('netlife'),
        marketplace: !!findTool('apps', 'store'),
        events: !!findTool('crm', 'events'),
        mediaLibrary: !!findTool('crm', 'media-library'),
        memberships: !!findTool('crm', 'memberships'),
        indexnow: !!findTool('seo', 'indexnow'),
        searchOpportunities: !!findTool('seo', 'search-opportunities'),
        urlInspection: !!findTool('seo', 'url-inspection'),
        ga4Health: !!findTool('traffic', 'ga4-health'),
        // FlexMLS Classic UI (2026-12-20 ruling + parallel lane): the Realty
        // directory group lights up when the FLEXMLS_UI-gated realty toolkit
        // is registered in this process — the toolkit only exists then.
        flexmls: !!findTool('realty', 'search'),
        // Grow Classic parity (2026-12-20): the Grow directory group lights up
        // when the grow toolkit is registered in this process.
        grow: toolkitHas('grow'),
      };
      const scope = { workspaceId: wid, projectId: d.project.id, userId: req.auth.user.id, role: req.auth.user.role };
      const [homeCenter, todayCenter] = await Promise.all([
        loadHomeCenterData({ workspaceId: wid, project: d.project, lang: req.lang }),
        loadTodayCenterData({ workspaceId: wid, project: d.project, lang: req.lang }).catch(() => null),
      ]);
      let store = null;
      if (features.store) {
        try {
          const shelf = await import('../merch/shelf.js');
          const [reports, pos] = await Promise.all([shelf.shelfReports(scope), shelf.listPurchaseOrders(scope)]);
          store = {
            lowStockCount: (reports.lowStock || []).length,
            deadStockCents: Number(reports.deadStockTiedUpCents || 0),
            draftPos: (pos || []).filter((p) => ['draft', 'pending_approval'].includes(p.status)).length,
          };
        } catch { store = null; }
      }
      let weekly = null;
      try {
        const { loadWeekly } = await import('../ros/weekly-scorecard.js');
        weekly = await loadWeekly(scope);
      } catch { weekly = null; }
      d.classicHome = buildClassicHomeModel({
        homeCenter, today: d.today, todayCenter,
        portfolio: d.portfolio, actions: d.actions, suggestions: d.suggestions, aside: d.aside || null,
        project: d.project, features, store, weekly,
      });
      // The layout renders its own Next-moves/Sources aside when `aside` is
      // passed; the business center carries both itself (hero + Sources
      // panel), so the layout aside must not double-render beside it.
      d.aside = null;
      return reply.page('saas/overview-center.ejs', d);
    }
    return reply.page('saas/overview.ejs', d);
  });

  registerContractorSetup(app, { data, webUrl });
  app.get('/onboarding', { preHandler: auth }, async (req, reply) => onboarding(req, reply, await data(req, 'Set up your business')));
  app.post('/onboarding/projects', { preHandler: auth }, async (req, reply) => {
    const raw = String(req.body?.domain || '').trim();
    const domain = webUrl(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, '');
    const name = String(req.body?.name || domain).trim().slice(0,191);
    const conn = await getPool().getConnection();
    let id;
    try {
      await conn.beginTransaction();
      const [ws] = await conn.query('SELECT * FROM workspaces WHERE id=? FOR UPDATE', [req.auth.workspace.id]);
      const [count] = await conn.query('SELECT COUNT(*) n FROM projects WHERE workspace_id=?', [ws[0].id]);
      const cap = withinCap(planFor(ws[0]), 'projects', Number(count[0].n));
      if (!cap.ok) throw bad(cap.reason);
      const [row] = await conn.query('INSERT INTO projects (workspace_id,name,domain,settings) VALUES (?,?,?,?)', [ws[0].id,name,domain,JSON.stringify({ rank_schedule:'off' })]);
      id = row.insertId; await conn.commit();
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
    reply.setCookie('rh_project', String(id), { path:'/', sameSite:'lax', httpOnly:true });
    return reply.redirect(`/onboarding?project=${id}`);
  });
  app.post('/onboarding/schedule', { preHandler: manage }, async (req, reply) => {
    const p = await ownedProject(req.auth.workspace.id, Number(req.body?.project));
    if (!p) throw bad('Choose a project');
    const frequency = String(req.body?.frequency || 'off');
    if (!['off','daily','weekly'].includes(frequency)) throw bad('Choose a valid schedule');
    if (frequency !== 'off' && req.body?.confirm !== 'yes') throw bad('Confirm that scheduled checks use your data allowance');
    const row = await one('SELECT settings FROM projects WHERE id=? AND workspace_id=?', [p.id,req.auth.workspace.id]);
    await q('UPDATE projects SET settings=? WHERE id=? AND workspace_id=?', [JSON.stringify({...json(row.settings),rank_schedule:frequency}),p.id,req.auth.workspace.id]);
    return reply.redirect(`/onboarding?project=${p.id}&saved=1`);
  });
  app.post('/onboarding/run', { preHandler: auth }, async (req, reply) => {
    const p = await ownedProject(req.auth.workspace.id, Number(req.body?.project));
    if (!p) throw bad('Choose a project');
    const type = req.body?.kind === 'rank' ? 'rank_check' : 'site_audit';
    await enqueue(type,{key:`manual:${type}:${p.id}`,projectId:p.id},{workspaceId:req.auth.workspace.id,dedupe:true});
    return reply.redirect('/overview');
  });

  app.get('/settings/connections', { preHandler: manage }, async (req, reply) => {
    const d = await data(req, 'Project connections');
    d.connections = d.project ? await q('SELECT kind,updated_at FROM project_connections WHERE workspace_id=? AND project_id=?',[req.auth.workspace.id,d.project.id]) : [];
    return reply.page('saas/connections.ejs',d);
  });
  app.post('/settings/connections', { preHandler: manage }, async (req, reply) => {
    const wid=req.auth.workspace.id, pid=Number(req.body?.project), kind=String(req.body?.kind || '');
    const p=await ownedProject(wid,pid); if(!p) throw bad('Choose a project');
    if(req.body?.action==='disconnect') {
      await q('DELETE FROM project_connections WHERE workspace_id=? AND project_id=? AND kind=?',[wid,pid,kind]);
    } else {
      const b=req.body || {}; let values;
      if(kind==='meta') { if(!b.token || !/^\d+$/.test(b.pageId || '')) throw bad('Provide a Page ID and access token'); values={token:String(b.token).trim(),pageId:String(b.pageId)}; }
      else if(kind==='ghl') { if(!b.token || !/^[a-zA-Z0-9_-]+$/.test(b.locationId || '')) throw bad('Provide a location ID and token'); if(b.gbpAccountId && !/^[a-zA-Z0-9_-]{1,191}$/.test(b.gbpAccountId)) throw bad('Enter a valid Google Business Profile account ID'); values={token:String(b.token).trim(),locationId:String(b.locationId),gbpAccountId:String(b.gbpAccountId || '')}; }
      else if(kind==='wordpress') {
        const u=webUrl(String(b.url || ''));
        const url=u.origin+u.pathname.replace(/\/+$/,'');
        if (u.protocol!=='https:' || typeof b.username!=='string' || !b.username.trim() || typeof b.password!=='string' || !b.password.trim()) throw bad('WordPress needs HTTPS, a username and an application password');
        if (u.search || u.hash || url.length>255 || /\/(?:wp-admin|wp-json|wp-login\.php)(?:\/|$)/i.test(u.pathname)) {
          throw bad('Use the HTTPS WordPress site URL including its subdirectory, without a login page, API path or query.');
        }
        values={url,username:String(b.username).trim(),password:String(b.password)};
      }
      else if(kind==='flexmls' || kind==='spark') { const t=String(b.token || '').trim().replace(/^Bearer\s+/i,''); if(!/^[\x21-\x7e]{8,4096}$/.test(t)) throw bad(kind==='flexmls'?'Paste the FlexMLS MCP token':'Paste the Spark API access token'); values={token:t}; } // realty-flexmls
      else if(kind==='goodleap') { const u=String(b.username || '').trim(); const pw=String(b.password || ''); if(!u || u.length>191 || !pw || pw.length>1024) throw bad('Provide the GoodLeap username and password'); values={username:u,password:pw}; } // RX-w6-32: sealed like every connection; saving does not verify access
      else throw bad('Unknown connection');
      await saveProjectConnection(wid,pid,kind,values);
    }
    return reply.redirect(`/settings/connections?project=${pid}`);
  });

  app.get('/actions', { preHandler: auth }, async (req,reply) => {
    const d=await data(req,'Actions');
    d.actions=await q('SELECT a.*,p.name project_name,u.name assigned_name FROM customer_actions a JOIN projects p ON p.id=a.project_id AND p.workspace_id=a.workspace_id LEFT JOIN users u ON u.id=a.assigned_user_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? ORDER BY a.status,FIELD(a.priority,"high","medium","low"),a.id DESC',[req.auth.workspace.id]);
    d.members=await q('SELECT id,name,email FROM users WHERE workspace_id=?',[req.auth.workspace.id]);
    if(req.query.format==='csv') {
      reply.type('text/csv').header('Content-Disposition','attachment; filename="rankhub-actions.csv"');
      return toCsv([{key:'project_name',label:'Project'},{key:'title',label:'Action'},{key:'status',label:'Status'},{key:'priority',label:'Priority'},{key:'source_url',label:'Evidence'}],d.actions);
    }
    if (['owner','admin'].includes(req.auth.user.role)) {
      const receipts=await q(`SELECT x.action_id,x.site,x.body_sha,x.state,x.external_id,x.detail FROM external_actions x
        JOIN customer_actions a ON a.id=x.action_id AND a.workspace_id=x.workspace_id
        JOIN projects p ON p.id=a.project_id AND p.workspace_id=a.workspace_id
        WHERE x.provider='wordpress' AND x.workspace_id=?`,[req.auth.workspace.id]);
      const byId=new Map(receipts.map(r=>[r.action_id,receiptView(r)]));
      for (const action of d.actions) action.wp=byId.get(action.id);
    }
    return reply.page('saas/actions.ejs',d);
  });
  app.post('/actions', { preHandler: auth }, async (req,reply) => {
    const wid=req.auth.workspace.id,p=await ownedProject(wid,Number(req.body?.project));
    if(!p) throw bad('Choose a project');
    const title=String(req.body?.title || '').trim().slice(0,191); if(!title) throw bad('Enter an action');
    const source=req.body?.source_url ? webUrl(String(req.body.source_url)).toString() : null;
    const priority=['high','medium','low'].includes(req.body?.priority)?req.body.priority:'medium';
    await q('INSERT INTO customer_actions (workspace_id,project_id,title,details,source_url,observed_at,priority,created_by) VALUES (?,?,?,?,?,NOW(),?,?)',[wid,p.id,title,String(req.body?.details || '').slice(0,20000),source,priority,req.auth.user.id]);
    return reply.redirect('/actions');
  });
  app.post('/actions/:id', { preHandler: auth }, async (req,reply) => {
    const wid=req.auth.workspace.id, id=Number(req.params.id);
    const row=await one('SELECT * FROM customer_actions WHERE id=? AND workspace_id=?',[id,wid]);
    if(!row) return reply.code(404).send('Action not found');
    const status=String(req.body?.status || ''); if(!['open','in_progress','done'].includes(status)) throw bad('Invalid status');
    const assigned=Number(req.body?.assigned_user_id) || null;
    if(assigned && !await one('SELECT id FROM users WHERE id=? AND workspace_id=?',[assigned,wid])) throw bad('Choose a member of this workspace');
    await q('UPDATE customer_actions SET status=?,assigned_user_id=? WHERE id=? AND workspace_id=?',[status,assigned,id,wid]);
    return reply.redirect(req.body?.back === '/overview' ? '/overview' : '/actions'); // Overview's Next moves marks done in place
  });
  app.post('/actions/:id/wordpress-draft', { preHandler: manage }, async (req,reply) => {
    if (req.auth.kind==='api-key' || req.auth.impersonator || req.auth.support) return reply.code(403).send('Sign in as an owner or administrator.');
    const action=await one('SELECT * FROM customer_actions WHERE id=? AND workspace_id=?',[Number(req.params.id),req.auth.workspace.id]);
    if(!action) return reply.code(404).send('Action not found');
    if(req.body?.confirm!=='yes') throw bad('Confirm creation of a WordPress draft');
    return withContext({workspaceId:req.auth.workspace.id,projectId:action.project_id,allowPaid:false},async()=>{
      const c=connectionFor('wordpress'); if(!c) throw bad('Connect WordPress for this project first');
      const content=String(req.body?.content || '').trim();
      // Claim rules (Fix-it lane, 2026-11-30): 'complete' means a draft whose ID read back from WordPress;
      // an unconfirmed claim blocks with the recorded reason, never a bare "already sent"; a 'failed' claim
      // was definitively refused (nothing was created), so it is cleared and the send may be retried.
      const prior=await one('SELECT * FROM external_actions WHERE workspace_id=? AND action_id=? AND provider="wordpress"',[req.auth.workspace.id,action.id]);
      if (req.body.intent==='verify') {
        const checked=await checkReceipt(prior,c,req.body,saasDeps.wordpressFetch);
        if (checked.error) return reply.code(409).send(checked.error);
        const result=await q(`UPDATE external_actions SET state='complete',external_id=?,detail=NULL
          WHERE workspace_id=? AND action_id=? AND id=? AND state='uncertain'`,[checked.id,req.auth.workspace.id,action.id,prior.id]);
        if (!result.affectedRows) return reply.code(409).send('The receipt changed. Refresh this page.');
        return reply.redirect('/actions');
      }
      if (req.body.intent || !content || content.length>50000) throw bad('Enter draft content, up to 50,000 characters');
      if(prior?.state==='complete') return reply.code(409).send(`A WordPress draft (#${prior.external_id}) was already created for this action and verified in WordPress. Check WordPress to review or publish it.`);
      if(prior && prior.state!=='failed') return reply.code(409).send(`A previous draft request for this action could not be confirmed either way${prior.detail ? ` (${prior.detail})` : ''}. Check WordPress first; if no draft is there, ask your administrator to reconcile the existing request before sending again.`);
      if(prior?.state==='failed') await q('DELETE FROM external_actions WHERE id=? AND workspace_id=?',[prior.id,req.auth.workspace.id]);
      const claim=await q('INSERT IGNORE INTO external_actions (workspace_id,action_id,provider,site,body_sha) VALUES (?,?,"wordpress",?,?)',
        [req.auth.workspace.id,action.id,c.url,draftSha(action.title,content)]);
      if(!claim.affectedRows) return reply.code(409).send('A draft request for this action is already in progress or unconfirmed. Check WordPress or ask your administrator to reconcile the existing request.');
      let post;
      try {
        post=await createWordPressDraft(c,{title:action.title,content});
        await q('UPDATE external_actions SET state="complete",external_id=? WHERE id=? AND workspace_id=?',[String(post.id),claim.insertId,req.auth.workspace.id]);
      } catch (e) {
        req.log?.warn({ err: e }, 'WordPress draft send failed (action)');
        if(e?.definitive) {
          await q('UPDATE external_actions SET state="failed",detail=? WHERE id=? AND workspace_id=?',[String(e.message).slice(0,500),claim.insertId,req.auth.workspace.id]);
          return reply.code(502).send(`Not sent: ${e.message} Nothing was created in WordPress, so fix the cause and send again.`);
        }
        await q('UPDATE external_actions SET state="uncertain",external_id=?,detail=? WHERE id=? AND workspace_id=?',[e.postId||post?.id||null,String(e?.message || e).slice(0,500),claim.insertId,req.auth.workspace.id]);
        return reply.code(502).send(`The draft could not be confirmed: ${e?.message || e} Check WordPress before sending again; an automatic retry could create a duplicate.`);
      }
      await q('UPDATE customer_actions SET details=CONCAT(COALESCE(details,""),?) WHERE id=? AND workspace_id=?',[`\nWordPress draft created: ${Number(post.id)} at ${c.url}`,action.id,req.auth.workspace.id]);
      return reply.redirect('/actions');
    });
  });
  // ---- r13-seo ---- Semrush #75: a saved document -> WordPress DRAFT (owner/admin, browser session) or .docx / HTML.
  const contentDoc = async (req) => one('SELECT * FROM content_docs WHERE id=? AND workspace_id=?', [Number(req.params.id), req.auth.workspace.id]);
  const docMeta = (d) => { try { return typeof d.meta === 'string' ? JSON.parse(d.meta || '{}') || {} : d.meta || {}; } catch { return {}; } };
  const backTo = (doc, msg) => `/content/my-content?doc=${doc.id}${doc.project_id ? `&project=${doc.project_id}` : ''}&wp=${encodeURIComponent(msg)}`;
  const backToContent = (doc) => `/content/my-content?doc=${doc.id}${doc.project_id ? `&project=${doc.project_id}` : ''}`;
  app.post('/content/docs/:id/wordpress-draft', { preHandler: manage }, async (req, reply) => {
    if (req.auth.kind === 'api-key' || req.auth.impersonator || req.auth.support) return reply.code(403).send('A WordPress draft is created from a browser session of a workspace owner or admin, never an API key.');
    const doc = await contentDoc(req);
    if (!doc) return reply.code(404).send('Document not found');
    if (!PUBLISH_KINDS.includes(doc.kind)) throw bad('Download this document instead of sending it to WordPress.');
    if (req.body?.confirm !== 'yes') throw bad('Tick the box to confirm the WordPress request.');
    if (req.body.intent && req.body.intent!=='verify') throw bad('Invalid WordPress request.');
    const project = doc.project_id ? await projectFor(doc.project_id, req.auth.workspace.id) : null;
    if (!project) throw bad('This document is not tied to a project, so there is no WordPress site to send it to');
    const meta = docMeta(doc);
    const {title,html,sha}=draftPayload(doc);
    const body = String(doc.body || '');
    if (!body.trim() || body.length > 200000) throw bad('The document is empty or too long for a draft');
    // The publish gate runs with the project (900100 is the realty licence and never passes on Acme Roofing),
    // before any connection is read or any request leaves. A block is never a pass, and there is no "verified" release.
    const gate = prePublishQA({ channel: 'blog', profile: `project:${project.id}`, text: `${title}\n${body}`, html }, { project });
    if (!gate.ok) {
      if (String(req.headers.accept || '').includes('application/json')) return reply.code(422).send({ error: 'qa_blocked', failing: gate.failing, blocks: gate.blocks.map((b) => ({ id: b.id, message: b.message, evidence: b.evidence })) });
      const why = gate.blocks.map((b) => `${b.id}: ${b.message}${b.evidence?.length ? ` (${b.evidence.join(', ')})` : ''}`).join(' · ');
      return reply.code(422).type('text/plain; charset=utf-8').send(`Not sent: the pre-publish check blocked this draft. ${why}`);
    }
    return withContext({ workspaceId: req.auth.workspace.id, projectId: project.id, allowPaid: false }, async () => {
      const c = connectionFor('wordpress'); if (!c) throw bad('Connect WordPress for this project first (Settings > Connections)');
      if (req.body.version && req.body.version!==sha) return reply.code(409).send('The saved document changed. Review it again.');
      // Claim rules (Fix-it lane, 2026-11-30): 'complete' means a draft whose ID read back from WordPress;
      // an unconfirmed claim blocks with the recorded reason, never a bare "already sent"; a 'failed' claim
      // was definitively refused (nothing was created), so it is cleared and the send may be retried.
      const prior = await one('SELECT * FROM content_wp_drafts WHERE workspace_id=? AND doc_id=? AND body_sha=?', [req.auth.workspace.id, doc.id, sha]);
      if (prior && Number(prior.project_id)!==Number(project.id)) return reply.code(409).send('This receipt belongs to another project.');
      if (req.body.intent==='verify') {
        const checked=await checkReceipt(prior,c,req.body,saasDeps.wordpressFetch);
        if (checked.error) return reply.code(409).send(checked.error);
        const result=await q(`UPDATE content_wp_drafts SET state='complete',external_id=?,detail=NULL
          WHERE workspace_id=? AND project_id=? AND doc_id=? AND id=? AND state='uncertain'`,
          [checked.id,req.auth.workspace.id,project.id,doc.id,prior.id]);
        if (!result.affectedRows) return reply.code(409).send('The receipt changed. Refresh this page.');
        return reply.redirect(backToContent(doc));
      }
      if (prior?.state === 'complete') return reply.code(409).send(`This exact text was already sent as WordPress draft #${prior.external_id} — verified in WordPress when sent. Edit the document to send a changed draft.`);
      if (prior && prior.state !== 'failed') return reply.code(409).send(`A previous send of this exact text could not be confirmed either way${prior.detail ? ` (${prior.detail})` : ''}. Check WordPress first; if the draft is not there, ask your administrator to reconcile the unconfirmed claim before sending again.`);
      if (prior?.state === 'failed') await q('DELETE FROM content_wp_drafts WHERE id=? AND workspace_id=?', [prior.id, req.auth.workspace.id]);
      const claim = await q('INSERT IGNORE INTO content_wp_drafts (workspace_id,project_id,doc_id,body_sha,site,created_by) VALUES (?,?,?,?,?,?)', [req.auth.workspace.id, project.id, doc.id, sha, String(c.url).slice(0, 255), req.auth.user.id]);
      if (!claim.affectedRows) return reply.code(409).send('A send of this exact text is already in progress or unconfirmed. Check WordPress before sending again.');
      let post;
      try {
        post = await createWordPressDraft(c, { title, content: html, excerpt: meta.meta_description ? String(meta.meta_description).slice(0, 500) : undefined });
        await q('UPDATE content_wp_drafts SET state="complete",external_id=? WHERE id=? AND workspace_id=?', [String(post.id), claim.insertId, req.auth.workspace.id]);
      } catch (e) {
        req.log?.warn({ err: e }, 'WordPress draft send failed (content doc)');
        if (e?.definitive) {
          await q('UPDATE content_wp_drafts SET state="failed",detail=? WHERE id=? AND workspace_id=?', [String(e.message).slice(0, 255), claim.insertId, req.auth.workspace.id]);
          return reply.code(502).send(`Not sent: ${e.message} Nothing was created in WordPress, so fix the cause and send again.`);
        }
        await q('UPDATE content_wp_drafts SET state="uncertain",external_id=?,detail=? WHERE id=? AND workspace_id=?', [e.postId||post?.id||null,String(e?.message || e).slice(0, 255), claim.insertId, req.auth.workspace.id]);
        return reply.code(502).send(`The draft could not be confirmed: ${e?.message || e} Check WordPress before sending again; an automatic retry could create a duplicate.`);
      }
      return reply.redirect(backTo(doc, `WordPress draft #${Number(post.id)} created at ${c.url} (status draft; review and publish it in WordPress).`));
    });
  });
  app.post('/content/docs/:id/google-doc', { preHandler: manage }, async (req, reply) => {
    if (req.auth.kind === 'api-key') return reply.code(403).send('A Google Doc is created from a browser session of a workspace owner or admin, never an API key.');
    const doc = await contentDoc(req);
    if (!doc) return reply.code(404).send('Document not found');
    if (req.body?.confirm !== 'yes') throw bad('Tick the box to create a Google Doc');
    if (!PUBLISH_KINDS.includes(doc.kind)) throw bad(`A ${doc.kind} document cannot be copied to Google Docs from this page`);
    const meta = docMeta(doc);
    const title = String(meta.seo_title || doc.title || 'Document').trim().slice(0, 300) || 'Document';
    const body = String(doc.body || '').slice(0, 200000);
    if (!body.trim()) throw bad('The document is empty');
    const digest = crypto.createHash('sha256').update(`${title}\n${body}`).digest('hex');
    let claim = await one('SELECT id,state,external_id FROM content_google_docs WHERE workspace_id=? AND doc_id=? AND body_sha=?', [req.auth.workspace.id, doc.id, digest]);
    if (claim?.state === 'complete' && claim.external_id) {
      return reply.redirect(`${backToContent(doc)}&gdoc=${encodeURIComponent(claim.external_id)}&gdoc_state=ready`);
    }
    if (claim && claim.state !== 'failed') {
      if (claim.external_id) return reply.redirect(`${backToContent(doc)}&gdoc=${encodeURIComponent(claim.external_id)}&gdoc_state=uncertain`);
      return reply.code(409).send('Google did not confirm the previous request. Check My Drive before retrying; RankHub will not create a duplicate automatically.');
    }
    if (claim) {
      const reset = await q('UPDATE content_google_docs SET state="pending",detail=NULL WHERE id=? AND workspace_id=? AND state="failed"', [claim.id, req.auth.workspace.id]);
      if (!reset.affectedRows) return reply.code(409).send('This Google Docs request is already being handled. Reload the document and check its status.');
    } else {
      const inserted = await q('INSERT IGNORE INTO content_google_docs (workspace_id,doc_id,body_sha,state,created_by) VALUES (?,?,?,"pending",?)', [req.auth.workspace.id, doc.id, digest, req.auth.user.id]);
      if (!inserted.affectedRows) return reply.code(409).send('This Google Docs request is already being handled. Reload the document and check its status.');
      claim = { id: inserted.insertId };
    }
    let externalId = null;
    try {
      const rendered = googleDocContent({ title, body });
      const created = await google.createDocument(req.auth.workspace.id, { title, ...rendered });
      externalId = created.id;
      await q('UPDATE content_google_docs SET state="complete",external_id=?,detail=NULL WHERE id=? AND workspace_id=?', [created.id, claim.id, req.auth.workspace.id]);
      return reply.redirect(`${backToContent(doc)}&gdoc=${encodeURIComponent(created.id)}&gdoc_state=ready`);
    } catch (error) {
      externalId = externalId || (error.documentId && /^[A-Za-z0-9_-]{10,128}$/.test(String(error.documentId)) ? String(error.documentId) : null);
      const rejected = error.code === 'needs_connect' || (Number(error.statusCode) >= 400 && Number(error.statusCode) < 500);
      const state = externalId || !rejected ? 'uncertain' : 'failed';
      await q('UPDATE content_google_docs SET state=?,external_id=?,detail=? WHERE id=? AND workspace_id=?', [state, externalId, String(error.message || 'Google Docs request failed').slice(0, 255), claim.id, req.auth.workspace.id]);
      if (externalId) return reply.redirect(`${backToContent(doc)}&gdoc=${encodeURIComponent(externalId)}&gdoc_state=uncertain`);
      return reply.code(502).send(state === 'failed'
        ? `Google Docs rejected the request: ${error.message}. Reconnect Google or enable the Docs API, then try again.`
        : 'Google did not confirm whether the document was created. Check My Drive before trying again; RankHub will not retry it automatically.');
    }
  });
  app.post('/content/docs/:id/google-doc/retry', { preHandler: manage }, async (req, reply) => {
    if (req.body?.confirm !== 'no_document') throw bad('Confirm that you checked My Drive and did not find a document from the uncertain request');
    const doc = await contentDoc(req);
    if (!doc) return reply.code(404).send('Document not found');
    const meta = docMeta(doc);
    const title = String(meta.seo_title || doc.title || 'Document').trim().slice(0, 300) || 'Document';
    const digest = crypto.createHash('sha256').update(`${title}\n${String(doc.body || '')}`).digest('hex');
    const reset = await q('UPDATE content_google_docs SET state="failed",detail="Owner confirmed no file was created" WHERE workspace_id=? AND doc_id=? AND body_sha=? AND state="uncertain" AND external_id IS NULL', [req.auth.workspace.id, doc.id, digest]);
    if (!reset.affectedRows) return reply.code(409).send('No unresolved Google Docs request was found for this version. Reload the document and check its status.');
    return reply.redirect(backToContent(doc));
  });
  app.get('/content/docs/:id/export.:ext', { preHandler: auth }, async (req, reply) => {
    const ext = String(req.params.ext || '');
    if (!['docx', 'html'].includes(ext)) return reply.code(404).send('Unknown export format');
    const doc = await contentDoc(req);
    if (!doc) return reply.code(404).send('Document not found');
    const meta = docMeta(doc);
    const title = String(meta.seo_title || doc.title || 'Document');
    reply.header('Content-Disposition', `attachment; filename="${exportName(doc, ext)}"`).header('Cache-Control', 'private, no-store');
    if (ext === 'html') return reply.type('text/html; charset=utf-8').send(docToHtmlFile({ title, body: doc.body, metaDescription: meta.meta_description }));
    return reply.type('application/vnd.openxmlformats-officedocument.wordprocessingml.document').send(docToDocx({ title, body: doc.body }));
  });
  // ---- end r13-seo ----
}
