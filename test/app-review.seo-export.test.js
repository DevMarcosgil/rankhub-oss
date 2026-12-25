import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { dbAvailable, resetTables } from './helpers.js';
import { DEFAULT_CHROME, launchPhone } from '../scripts/lib/cdp-phone.mjs';
import { createWorkspaceWithOwner, signSession } from '../src/auth.js';
import { q, closePool } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { setWorkspaceApps, APP_KEYS } from '../src/entitlements.js';
import { scoreGbpAudit } from '../src/harvest/gbp-audit.js';

test('SEO and GBP export the selected report without fetching a new audit', async t => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  const saved = config.appUrl;
  t.after(async () => { config.appUrl = saved; await app.close(); await closePool(); });
  const { workspaceId: ws, userId: uid } = await createWorkspaceWithOwner({
    email: randomUUID() + '@example.com', password: randomUUID(), workspaceName: 'Sample Roofing', plan: 'agency',
  });
  await setWorkspaceApps(ws, APP_KEYS);
  const addProject = async (name, domain) => (await q('INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)', [ws, name, domain])).insertId;
  const other = await addProject('Other business', 'other.example');
  const pid = await addProject('Roof & Repair', 'roof.example');
  const crawl = async (id, rule, url) => {
    const row = await q("INSERT INTO crawls (project_id,workspace_id,state,pages_crawled,finished_at) VALUES (?,?,'done',1,UTC_TIMESTAMP())", [id, ws]);
    await q("INSERT INTO crawl_issues(crawl_id,rule_id,severity,url) VALUES (?,?,'error',?)", [row.insertId, rule, url]);
  };
  await crawl(pid, 'missing_title', 'https://roof.example/gutters?token=private-example');
  await crawl(other, 'other_issue', 'https://other.example/');
  const audit = scoreGbpAudit({ info: { title: 'Roofing', category: 'Roofing contractor', cid: '123' } });
  audit.failing = [{ id: 'A', text: 'Missing hours', detail: 'No weekend hours', fix: 'Check opening times', earned: 0, points: 2 }];
  audit.drafts = [{ text: 'private draft' }];
  await q('INSERT INTO gbp_audits (workspace_id,cid,label,state,result,raw,started_at,finished_at) VALUES (?, "123","Roofing","done",?,?,NOW(),NOW())',
    [ws, JSON.stringify(audit), JSON.stringify({ monitorProjectId: pid, private: 'private raw details' })]);
  const session = signSession({ uid, wid: ws, sv: 0, exp: Date.now() + 600000 });
  const urls = ['/seo/optimizer?project=' + pid, '/local/gbp-audit?cid=123&project=' + pid];
  const page = async url => {
    const res = await app.inject({ url, headers: { cookie: 'rh_session=' + session, accept: 'text/html' } });
    assert.equal(res.statusCode, 200);
    const data = res.body.match(/href="data:text\/markdown;charset=utf-8,([^"]+)"/);
    assert.ok(data, 'Missing download on ' + url);
    const md = decodeURIComponent(data[1]);
    assert.match(md, /# AI Fix Pack/);
    assert.match(md, /do not auto-publish without owner approval/i);
    assert.doesNotMatch(md, /private-example|private draft|private raw details/);
    return md;
  };
  await t.test('the optimizer export has the active site and queue detail', async () => {
    const md = await page(urls[0]);
    assert.match(md, /Roof & Repair/);
    assert.match(md, /https:\/\/roof.example\/gutters/);
    assert.match(md, /missing_title/);
    assert.doesNotMatch(md, /other\.example|other_issue|Missing hours/);
  });
  await t.test('a saved profile exports its failing checks and advice only on the matching project', async () => {
    const md = await page(urls[1]);
    assert.match(md, /Missing hours/);
    assert.match(md, /Check opening times/);
    assert.doesNotMatch(md, /missing_title|other\.example/);
    const mismatch = await page('/local/gbp-audit?cid=123&project=' + other);
    assert.doesNotMatch(mismatch, /Missing hours|Check opening times/);
    const empty = await page('/local/gbp-audit?project=' + pid);
    assert.match(empty, /no completed|no saved/i);
  });
  await t.test('Chromium downloads and copies identical Markdown', { skip: !existsSync(DEFAULT_CHROME) }, async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = config.appUrl = 'http://127.0.0.1:' + app.server.address().port;
    const dir = await mkdtemp(join(tmpdir(), 'rankhub-fix-pack-'));
    const phone = await launchPhone({ width: 390, height: 844, mobile: true });
    try {
      await phone.setCookies(base, { rh_session: session, rh_project: pid });
      await phone.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
      await phone.send('Browser.grantPermissions', { origin: base, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      await phone.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      for (const path of urls) {
        await phone.open(base + path);
        await phone.send('Page.bringToFront');
        const filename = await phone.evaluate('document.querySelector(".seo-ai-export-bar a")?.download');
        assert.match(filename || '', /^roof\.example-[a-z0-9-]+\.md$/);
        await phone.send('Runtime.evaluate', { userGesture: true,
          expression: 'document.querySelector(".seo-ai-export-bar [data-copy-text]").click()' });
        await sleep(150);
        const copied = await phone.send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true,
          expression: 'navigator.clipboard.readText()' });
        assert.ok(!copied.exceptionDetails, copied.result.description);
        await phone.evaluate('document.querySelector(".seo-ai-export-bar a").click()');
        const file = join(dir, filename);
        for (let i = 0; i < 50 && !existsSync(file); i++) await sleep(100);
        const data = await readFile(file, 'utf8');
        assert.match(data, /# AI Fix Pack/);
        assert.ok(copied.result.value === data, 'clipboard matches downloaded Markdown');
      }
    } finally { await phone.close(); await rm(dir, { recursive: true, force: true }); }
  });
});
