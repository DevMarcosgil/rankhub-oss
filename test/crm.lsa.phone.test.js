// test/crm.lsa.phone.test.js: the Google LSA pages at 390x844: no sideways scroll, every visible control at least 24x24.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbAvailable, resetTables } from './helpers.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const parse = await import('../src/crm/lsa-parse.js');
const lsa = await import('../src/crm/lsa.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lsa');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(resetTables);
const SMALL = "(() => [...document.querySelectorAll('main a, main button, main select, main summary, main input:not([type=hidden]), main textarea')].filter(e => e.checkVisibility()).map(e => { const r = e.getBoundingClientRect(); return { t: (e.textContent || e.name || e.tagName).trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) }; }).filter(x => x.w < 24 || x.h < 24))()";

test('390px: the LSA settings + import page, the LSA-only board and LSA contacts fit and keep 24px taps', { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'p@example.com', password: 'longenough123', workspaceName: 'Phone Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: '000-000-0001, 000-000-0002' });
  for (const f of ['call.json', 'message-request.json', 'booking-assumed.json']) await lsa.upsertLsaLead(s, parse.parseLsaEmail(JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'))));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: p.insertId });
    for (const url of [`/crm/lsa?project=${p.insertId}`, `/crm/opportunities?project=${p.insertId}&source=lsa`, `/crm/opportunities?project=${p.insertId}&source=lsa&view=list`, `/crm/contacts?project=${p.insertId}&tag=lsa`]) {
      const m = await phone.open(base + url);
      assert.equal(m.overflow, false, `${url}: sideways scroll (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.deepEqual(await phone.evaluate(SMALL), [], `${url}: controls under 24x24`);
    }
    const page = await phone.evaluate("document.body.innerText");
    assert.match(page, /LSA/);
  } finally { await phone.close(); }
});
