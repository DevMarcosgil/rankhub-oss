// SEO > Indexing > IndexNow (flag SEO_INDEXNOW, default off). Engine: src/engines/indexnow.js.
//   Key       one per project, made here, hosted by the owner at https://<domain>/<key>.txt. "Check" reads that file.
//   Send      a write that leaves the server. Owner or admin only (action publish-indexnow is classed as publish in
//             src/security.js). The first press shows what would go; the second press (confirm=1) sends it.
//             Only URLs on the project domain; every host's key file is checked live before its POST.
//   Log       every host of every press, with the engine's HTTP status and the outcome.
// Nothing is sent while the flag is off, and a GET never sends anything.
import { registerTool } from './registry.js';
import { can, consumeRateLimit } from '../security.js';
import { config } from '../config.js';
import * as IN from '../engines/indexnow.js';

const COMPUTED = 'IndexNow is free and needs no account. The key is made by RankHub; the key file is hosted on your site. Before any URL is sent, RankHub reads https://<host>/<key>.txt and sends nothing to an engine unless the file holds exactly the key. The engine status shown is the HTTP answer of the engine that took the request; 202 means it accepted the JSON, and the engine checks the key file itself. Google does not take part in IndexNow.';

const CHECK = { found: 'found', missing: 'no key file', wrong_content: 'file holds other text', redirects: 'redirects', unreachable: 'not reachable', unknown: 'not checked (try again)' };
const fmt = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null);
const engineName = (endpoint) => { try { return endpoint ? new URL(endpoint).hostname : '-'; } catch { return '-'; } };

registerTool('seo/indexnow', async ({ req, workspace, project, user }) => {
  if (!config.seo?.indexnow) {
    return { state: 'empty', message: 'IndexNow is off on this server. The owner turns it on with SEO_INDEXNOW=1.', computed: 'Nothing is created, sent or stored while the flag is off.' };
  }
  if (!project) return { state: 'empty', message: 'Pick a project: the IndexNow key belongs to one project.', computed: COMPUTED };
  const domain = IN.normDomain(project.domain);
  if (!domain) {
    return { state: 'needs', message: 'This project has no website yet.', needs: { what: 'the project website', how: 'Set the domain on the project first.' }, computed: COMPUTED };
  }
  const scope = { workspaceId: workspace.id, projectId: project.id, userId: user?.id ?? null };
  const base = `/seo/indexnow?project=${project.id}`;
  const canPublish = can(req?.auth, 'publish');
  const canWrite = can(req?.auth, 'write');
  const canRun = can(req?.auth, 'run');
  let flash = null;
  let gate = null;

  if (req?.method === 'POST') {
    const action = String(req.query?.action || '');
    if (action === 'create-indexnow-key') {
      if (!canWrite) flash = 'Your role cannot create the IndexNow key.';
      else {
        const k = await IN.ensureKey(scope);
        flash = k.created ? 'Key created. Host the key file on your site, then press Check.' : 'The key already exists.';
      }
    } else if (action === 'check-indexnow-key') {
      const k = await IN.getKey(scope);
      if (!(await consumeRateLimit(`indexnow-check:${scope.workspaceId}:${scope.projectId}`, { limit: 10, seconds: 60 }))) {
        flash = 'Too many key checks. Wait a minute and try again.';
      } else if (!k) flash = 'Create the key first.';
      else {
        const c = await IN.checkKeyFile(domain, k.key_value);
        await IN.recordKeyCheck(scope, c.status);
        flash = c.message;
      }
    } else if (action === 'publish-indexnow') {
      if (!canPublish) flash = 'Only an owner or admin can send URLs to IndexNow.';
      else if (String(req.query?.confirm) !== '1') {
        const p = IN.parseUrls(domain, req.query?.urls);
        if (!p.accepted) flash = 'No URL on this project\'s domain to send. Paste full URLs such as https://' + domain + '/page/.';
        else gate = { count: p.accepted, hosts: [...p.hosts.keys()], skipped: p.rejected.length, urls: String(req.query?.urls || '').slice(0, 60000) };
      } else {
        const r = await IN.submit(scope, { domain, urls: req.query?.urls });
        if (!r.ok) flash = r.message;
        else return { redirect: `${base}&sent=${r.batchId}` };
      }
    }
  } else if (req?.query?.sent) {
    flash = `Batch ${String(req.query.sent).replace(/[^a-f0-9]/g, '').slice(0, 16)} sent. Each host's result is in the log below.`;
  }

  const key = await IN.getKey(scope);
  const log = await IN.recentLog(scope, 50);
  const kpis = [
    { label: 'Key', value: key ? 'Created' : 'Not created', sub: key ? `Key file: ${CHECK[key.check_status] || 'not checked yet'}${key.checked_at ? ` (${fmt(key.checked_at)})` : ''}` : 'Create one to start' },
    { label: 'Log rows', value: log.length, sub: log.length ? `last ${fmt(log[0].created_at)}` : 'no submits yet' },
  ];
  const tables = log.length ? [{
    title: 'Submit log',
    columns: [
      { key: 'when', label: 'When', kind: 'datetime' },
      { key: 'host', label: 'Host' },
      { key: 'urls', label: 'URLs', kind: 'int', align: 'right' },
      { key: 'code', label: 'Engine HTTP', kind: 'int', align: 'right' },
      { key: 'engine', label: 'Engine' },
      { key: 'outcome', label: 'Outcome', kind: 'chip' },
      { key: 'message', label: 'Detail' },
    ],
    rows: log.map((r) => ({ when: new Date(r.created_at).toISOString(), host: r.host, urls: Number(r.url_count), code: r.status_code, engine: engineName(r.endpoint), outcome: r.outcome, message: r.message })),
  }] : [];

  return {
    state: 'ok',
    flash,
    kpis,
    tables,
    view: 'seo-indexnow',
    extra: {
      self: base,
      domain,
      maxUrls: IN.MAX_URLS,
      canWrite,
      canRun,
      canPublish,
      gate,
      key: key ? { value: key.key_value, file: IN.keyFileUrl(domain, key.key_value), status: CHECK[key.check_status] || 'not checked yet', checkedAt: fmt(key.checked_at) } : null,
    },
    source: { name: 'IndexNow engines (Bing, Yandex, Yep) and the key file on your site', fetchedAt: log[0]?.created_at || null, cost: 0, cached: false },
    computed: COMPUTED,
  };
});
