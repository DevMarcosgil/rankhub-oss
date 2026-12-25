import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

Object.assign(process.env, { FEATURE_TOGGLE_PANEL:'1', CRM_THREAD_CARD_PEEK:'1', CRM_THREAD_CARD_ACTIONS:'1',
  CRM_SEND_ENABLED:'0', CRM_EMAIL_ENABLED:'0' });
await ensureTestDb();
const { tx, createContact } = await import('../src/crm/store.js');
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { threadCards, cardAction } = await import('../src/crm/thread-cards.js');
const { workspaceDisplay } = await import('../src/launch/feature-panel.js');
const pay = await import('../src/crm/payments.js');
let app;
before(async () => { await resetTables(); app = await buildApp({logger:false}); });
after(async () => { await app?.close(); await closePool(); });

async function fixture(name) {
  const {workspaceId,userId} = await createWorkspaceWithOwner({email:name+'@example.com',password:'test-pass-fixture',workspaceName:name,plan:'pro'});
  const browser = createBrowser(app,{cookie:'rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+360000})});
  const project = async slug => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [workspaceId,slug,slug+'.example'])).insertId;
  const projectId = await project(name);
  const scope = { workspaceId,projectId,userId,role:'owner',customUrl:true };
  const contact = await tx(db => createContact(db,scope,{name:'Example customer',email:'demo@example.com'}));
  const doc = await pay.createDocument(scope,{kind:'invoice',contact_id:contact.id,title:'Repair',due_date:'2027-12-30'});
  await pay.addLine(scope,{document_id:doc.id,description:'Labor',quantity:'1',unit_price:'90.01',taxable:'0'});
  await pay.finalize(scope,{document_id:doc.id});
  const act = card_action => cardAction(scope,{card_action,card_id:doc.id});
  const card = async () => (await threadCards(scope,contact,{canMoney:true,peek:true,actions:true})).find(c=>c.type==='invoice');
  const toggle = (key,enable=false,pid=projectId) => browser.post('/settings/feature-switches/workspace',
    {project:pid,key,enabled:enable?'1':'0',expected:enable?'0':'1'});
  const read = () => pay.readDocument(scope,doc.id);
  return { scope, browser, project, toggle, act, card, read };
}
const actions = 'crm_thread_card_actions';
const peek = 'crm_thread_card_peek';

test('view-only money access cannot mark paid or request another send from the thread', async () => {
  const t = await fixture('readonly');
  const {workspaceId,userId,projectId} = t.scope;
  await q("UPDATE users SET role='viewer' WHERE workspace_id=? AND id=?",[workspaceId,userId]);
  for (const key of ['card-invoice-paid','card-invoice-send']) {
    await assert.rejects(()=>t.act(key),e=>e.statusCode===403);
  }
  const card = await t.card();
  assert.ok(card.detail.some(row=>row.value==='$90.01'));
  assert.ok(!card.actions);
  assert.equal((await t.read()).status,'issued');
  assert.equal((await one('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=? AND project_id=?',[workspaceId,projectId])).n,0);
});

test('workspace restrictions apply across businesses, including direct actions, without changing another workspace', async () => {
  const a = await fixture('first-cards');
  const b = await fixture('second-cards');
  const pid = await a.project('branch-office');
  assert.ok((await a.card()).actions.length);
  assert.equal((await a.toggle(actions,false,pid)).statusCode,303);
  assert.equal((await a.toggle(peek,false,pid)).statusCode,303);
  const [first, second] = await Promise.all([a.card(),b.card()]);
  assert.equal(first.detail,undefined);
  assert.equal(first.actions,undefined);
  assert.ok(second.detail.length && second.actions.length);
  assert.equal(config.crm.threadCardActions,true);
  for (const op of ['card-invoice-paid','card-invoice-send','card-appt-cancel']) {
    await assert.rejects(()=>a.act(op),e=>e.statusCode===403);
  }
  assert.equal((await a.read()).status,'issued');
  assert.equal((await a.toggle(actions,true)).statusCode,303);
  assert.equal((await a.card()).detail,undefined);
  assert.equal((await a.act('card-invoice-paid')).status,'paid');
  assert.equal(Number((await a.read()).paid_cents),9001);
});

test('the server remains a ceiling and disabling the panel restores the server defaults', async () => {
  const a = await fixture('off-cards');
  assert.equal((await a.toggle(actions)).statusCode,303);
  try {
    config.crm.threadCardActions=false;
    assert.equal((await a.toggle(actions,true)).statusCode,409);
    await assert.rejects(()=>a.act('card-invoice-paid'), /off on this server/);
    config.crm.threadCardActions=true;
    config.featureTogglePanel=false;
    assert.equal((await workspaceDisplay(a.scope.workspaceId)).threadCardActions,true);
    assert.ok((await a.card()).actions.length);
    assert.equal((await a.toggle(actions,true)).statusCode,404);
  } finally { config.crm.threadCardActions=true; config.featureTogglePanel=true; }
  assert.equal((await a.card()).actions,undefined);
});

test('the private switches page needs no remote chart, script or font', async () => {
  const t = await fixture('local-switches');
  const res = await t.browser.get('/settings/feature-switches?project='+t.scope.projectId);
  assert.equal(res.statusCode,200);
  assert.ok(!/fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr\.net\/npm\/chart|unpkg\.com\/htmx/.test(res.body));
  assert.match(res.body,/Conversation details/);
  assert.match(res.body,/Call recording playback/);
});
