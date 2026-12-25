// Exercise real registration and permissions. The DB must be disposable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

for (const flag of ['TAB', 'RUNTIME', 'GOALS', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'ORG', 'DELEGATE', 'SOPS', 'CUSTOM_TOOLS', 'BRAIN']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.AGENT_LIBRARY = '0';
process.env.RANKHUB_FLOWS = '0';
process.env.HARNESS_SIGNING_KEY = randomUUID();
process.env.VAULT_MASTER_KEY = randomUUID();

test('owner navigation in a second project', async t => {
  const { dbAvailable, resetTables } = await import('./helpers.js');
  if (!await dbAvailable()) return t.skip('test database required');
  const { buildApp } = await import('../src/app.js');
  const { q, closePool } = await import('../src/db.js');
  const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
  const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
  const { listSops } = await import('../src/harness/sops.js');
  const { config } = await import('../src/config.js');
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });
  await resetTables();
  const { workspaceId: ws, userId: uid } = await createWorkspaceWithOwner({
    email: randomUUID() + '@example.com', password: randomUUID(), workspaceName: 'Sample Roofing', plan: 'agency',
  });
  await setWorkspaceApps(ws, APP_KEYS);
  const makeProject = async (name, domain) => Number((await q(
    'INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)', [ws, name, domain])).insertId);
  const other = await makeProject('Other business', 'other.example');
  const pid = await makeProject('Roofing and Building Services', 'roof.example');
  const session = signSession({ uid, wid: ws, sv: 0, exp: Date.now() + 600000 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  config.appUrl = base;
  const headers = { cookie: 'rh_session=' + session + '; rh_project=' + pid, accept: 'text/html' };
  const visit = (path, project = pid, options = {}) => app.inject({ headers,
    url: path + (path.includes('?') ? '&' : '?') + 'project=' + project, ...options });
  const page = async path => {
    const res = await visit(path);
    assert.equal(res.statusCode, 200, path + ' returned ' + res.statusCode);
    return res.body;
  };
  const { createBrowser } = await import('./helpers.js');
  const browser = createBrowser(app, {cookie: headers.cookie});
  await t.test('only a bare Harness link may fall back to a previously selected business', async () => {
    for (const query of ['project=invalid','projectId=' + other,'project_id=' + other,'project=' + pid + '&projectId=' + other]) {
      assert.equal((await browser.get('/harness?' + query)).statusCode, 404, query);
    }
    assert.equal((await browser.get('/harness')).headers.location, '/harness?project=' + pid);
  });
  await t.test('directory reads write a scoped activity row without recording the private query', async () => {
    const reads = () => q("SELECT request_json FROM harness_work_log WHERE workspace_id=? AND project_id=? AND tool='harness/page' ORDER BY id DESC", [ws,pid]);
    const before = (await reads()).length;
    await page('/harness/brain-search?q=privateTestText');
    const rows = await reads();
    assert.equal(rows.length, before + 1);
    const request = rows[0].request_json;
    assert.deepEqual(typeof request === 'string' ? JSON.parse(request) : request, {route:'/harness/brain-search'});
  });
  await t.test('SOPs can be saved in ROS and edited in Classic without changing projects', async () => {
    const form = {action:'save_sop', slug:'call-back', title:'Call back', body_md:'Check the job notes first.'};
    const res = await browser.post('/ros/settings/sops?project=' + pid, form);
    assert.equal(res.statusCode, 303);
    assert.match(res.headers.location, /saved=1/);
    assert.match(await page('/harness/sops?edit=call-back'), /Check the job notes first/);
    assert.equal((await listSops(ws, other)).length, 0);
  });
  await t.test('owner cannot modify a different project through a source or document ID', async () => {
    const sources = await import('../src/harness/brain/sources.js');
    const { publishSop } = await import('../src/harness/sops.js');
    const { getDocument } = await import('../src/harness/brain/documents.js');
    const doc = await publishSop(ws, other, {slug:'pricing', title:'Pricing', body_md:'Price guide'});
    const src = await sources.connectSource(ws, { projectId:other, name:'Other project', type:'fixture' });
    const wrong = {source_id:src.id, mode:'scheduled_sync', document_id:doc.id};
    for (const action of ['mode','pin','revoke']) {
      const ros = await browser.post('/ros/settings/brain?project=' + pid, { ...wrong, action });
      assert.equal(ros.statusCode, 404, action);
      const classic = await browser.post('/harness/brain/' + action + '?project=' + pid, wrong);
      assert.equal(classic.statusCode, 404, action);
    }
    assert.equal((await sources.getSource(ws,src.id)).mode, 'snapshot');
    assert.equal((await sources.getSource(ws,src.id)).status, 'active');
    assert.ok(!(await getDocument(ws,{id:doc.id,projectId:other})).pinned);
    assert.equal(await getDocument(ws,{id:doc.id,projectId:pid}), null);
    assert.equal((await browser.post('/ros/settings/brain?project=' + other, {...wrong,action:'mode'})).statusCode,303);
    assert.equal((await sources.getSource(ws,src.id)).mode,'scheduled_sync');
  });
  await t.test('ingest cannot mix project sources or job history', async () => {
    const { connectSource } = await import('../src/harness/brain/sources.js');
    const { buildManifest, startIngest, listIngestJobs } = await import('../src/harness/brain/ingest.js');
    const { createFixtureAdapter, registerAdapter } = await import('../src/harness/brain/connectors.js');
    registerAdapter('private-folder',createFixtureAdapter([]));
    const source = await connectSource(ws,{projectId:other, type:'private-folder'});
    for (const run of [() => buildManifest(ws,source.id,{ projectId:pid }),
                       () => startIngest(ws,{sourceId:source.id, projectId:pid})]) {
      await assert.rejects(run, {code:'not_found'});
    }
    const job = await startIngest(ws,{sourceId:source.id, projectId:other});
    assert.ok((await listIngestJobs(ws,{projectId:other})).some(j => j.id === job.id));
    assert.deepEqual(await listIngestJobs(ws,{projectId:pid}),[]);
    assert.ok(!(await page('/harness/brain')).includes('Ingest #' + job.id));
  });
  await t.test('opening an action from the tool directory cannot publish an empty SOP', async () => {
    const before = await listSops(ws, pid);
    const res = await visit('/harness/sop-propose?run=1');
    assert.deepEqual(await listSops(ws, pid), before);
    assert.equal(res.headers.location, '/harness/sops?project=' + pid);
    assert.equal((await visit('/harness/sop-propose', pid, {method:'HEAD'})).statusCode, 302);
    for (const command of ['sop-propose','chain-anchor','brain-learn','brain-constitution','brain-connect','memory-update','memory-restore']) {
      assert.equal((await visit('/harness/' + command + '?format=json')).statusCode, 405);
    }
    assert.deepEqual(await listSops(ws, pid), before);
  });
  for (const path of ['/ros/grow/journey', '/ros/grow/journey?work=plan', '/ros/grow/market-review']) {
    await t.test(path + ' renders readable content', async () => {
      const html = await page(path);
      assert.doesNotMatch(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,'').replace(/<[^>]+>/g,''), /\bundefined\b(?! ratios)|\[object Object\]/);
    });
  }
  for (const path of ['/ros/settings/brain', '/ros/settings/sops']) {
    await t.test(path + ' owner form can be opened and stays in scope', async () => {
      const html = await page(path);
      assert.ok(html.includes(path + '?project=' + pid));
      assert.equal((await visit(path, 2147483647)).statusCode, 404);
    });
  }
  await t.test('navigation omits disabled tools', async () => {
    assert.equal(config.flows.enabled, false);
    for (const path of ['/ros/today', '/ros/harness', '/harness', '/seo/optimizer', '/library', '/library/app/ask', '/library/app/all-tools']) {
      const html = await page(path);
      assert.ok(!/href="\/(ros\/)?(agents|flows)(?:\?|")/.test(html), path);
    }
  });
  for (const path of ['/seo/optimizer', '/local/gbp-audit']) {
    await t.test(path + ' can download and copy the same project report', async () => {
      const html = await page(path);
      const data = html.match(/href="data:text\/markdown;charset=utf-8,([^"]+)"/);
      assert.ok(data);
      const md = decodeURIComponent(data[1]);
      assert.match(md, /roof\.example/);
      assert.doesNotMatch(md, /other\.example/);
      assert.match(html, /data-copy-text="# AI Fix Pack/);
      assert.doesNotMatch(html, /href="\/seo\/ai-fix-pack.md/);
    });
  }
  await t.test('catalog CSV columns wrap inside the desktop page', { skip: !process.env.CHROME }, async () => {
    const { launchPhone } = await import('../scripts/lib/cdp-phone.mjs');
    const b = await launchPhone({ width: 1280, height: 900, mobile: false, scale: 1 });
    try {
      await b.setCookies(base, { rh_session: session, rh_project: pid });
      const m = await b.open(base + '/field/catalog?project=' + pid);
      assert.equal(await b.evaluate("document.body.innerText.includes('Header:')"), true);
      assert.equal(m.sw,1280);
    } finally { await b.close(); }
  });
  await t.test('project settings and AI controls fit small screens', { skip: !process.env.CHROME }, async () => {
    const { launchPhone } = await import('../scripts/lib/cdp-phone.mjs');
    const b = await launchPhone({ width: 360, height: 800, mobile: true, scale: 1 });
    try {
      await b.setCookies(base, { rh_session: session, rh_project: pid });
      for (const path of ['/settings/projects', '/harness', '/harness/brain', '/harness/sops', '/harness/approvals', '/harness/work-log', '/harness/custom-tools', '/harness/ai-permissions', '/ros/settings/brain', '/ros/settings/sops']) {
        const m = await b.open(base + path + '?project=' + pid);
        assert.equal(m.sw, 360, path);
        assert.equal(await b.evaluate("!!document.querySelector('meta[name=viewport]')"), true, path);
        if (path.startsWith('/harness/')) {
          assert.ok(await b.evaluate("!!document.querySelector('a[href=\"/harness?project=" + pid + "\"]')"), path);
        }
        if (path === '/settings/projects') {
          assert.equal(await b.evaluate("document.querySelector('#purge-" + other + "').form.querySelector('button').getBoundingClientRect().right <= 360"), true);
        }
      }
    } finally { await b.close(); }
  });
});
