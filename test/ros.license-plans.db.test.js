import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const root = '/ros/grow/licenses';
let app, owner, other, second;
const project = async (t, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
  [t.workspaceId, name, name + '.example'])).insertId;
async function tenant(name) {
  const t = await createWorkspaceWithOwner({ workspaceName: name, email: name + '@example.com', password: 'only-a-test-12345' });
  const cookie = 'rh_session=' + signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { ...t, browser: createBrowser(app, { cookie }), cookie, project: await project(t, name) };
}
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await tenant('license-forms');
  other = await tenant('license-outside');
  second = await project(owner, 'license-sibling');
});
after(async () => { await app?.close(); await closePool(); });
const get = async (t, p = t.project) => (await t.browser.get(root + '?format=json&project=' + p)).json();
const save = (t, body) => t.browser.post(root, { project: t.project, ...body });
const sample = {action:'add',state:'KY',title:'Business return',level:'state',authority:'Filing office',status:'scheduled',
  type:'filing',cadence:'monthly',expires:'2026-01-31',days:'10',evidence:'Official notice',notes:'Private account notes',
  responsible:'Finance manager',source:'https://revenue.ky.gov/',checked:'2025-12-01'};
const plan={action:'plan',industry:'realty',state:'KY',city:'Lexington',phase:'operate'};
const getRow=async id=>(await get(owner)).items.find(r=>r.id===id);
const okSave=async body=>{
  const res=await save(owner,body);
  assert.equal(res.statusCode,303,res.body.slice(0,175));
  return res.headers.location;
};
test('preview is read-only, offers official real estate starting points in every state, and Kentucky trade guidance',async()=>{
  const read=async(industry,city='Lexington')=>{
    const response=await owner.browser.get(root+'?project='+owner.project+'&state=KY&phase=operate&city='+city+'&industry='+industry+'&format=json');
    assert.equal(response.statusCode,200);
    return response.json();
  };
  const data=await read('realty');
  assert.equal(data.items.length,0);
  assert.equal(data.states.filter(s=>s.realty?.url?.startsWith('https://')&&s.realty.agency).length,51);
  assert.ok(data.preview.some(r=>r.source.includes('krec.ky.gov')));
  assert.ok(data.preview.some(r=>r.notes.includes('escrow')));
  assert.ok((await read('hvac','Louisville')).preview.some(r=>r.notes.includes('608')));
  assert.ok((await read('roofing','Louisville')).preview.some(r=>r.source.includes('louisvilleky.gov')));
  const page=await owner.browser.get(root+'?project='+owner.project+'&state=KY&industry=realty&city=Lexington');
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Kentucky Real Estate Commission/);
  assert.match(page.body,/Review checklist/);
  assert.doesNotMatch(page.body,/authority to file automatically/i);
});
test('trade research tasks are idempotent, location specific and tracked across the business lifecycle',async()=>{
  for(const invalid of [{industry:'fake'},{phase:'none'},{state:'??'},{city:''}]){
    assert.equal((await save(owner,{...plan,...invalid})).statusCode,400);
  }
  const results=await Promise.all([okSave(plan),okSave(plan)]);
  assert.ok(results.every(r=>r.includes('state=KY')));
  const initial=(await get(owner)).items;
  assert.ok(initial.length>=4);
  assert.ok(initial.every(r=>r.status==='research'&&!r.expires&&r.source.startsWith('https://')&&!r.checked));
  assert.equal(new Set(initial.map(r=>r.title)).size,initial.length);
  await okSave({...plan,city:'Louisville'});
  const secondCity=(await get(owner)).items;
  assert.equal(secondCity.length,initial.length+initial.filter(r=>r.level==='local').length);
  for(const phase of ['start','hire','team','expand','sale']) await okSave({...plan,phase});
  const full=(await get(owner)).items;
  assert.ok(full.some(r=>/transfer|sale/i.test(r.title)));
  assert.ok(full.some(r=>r.type==='filing'));
  assert.equal((await get(owner,second)).items.length,0);
});
test('recording a submission holds the deadline, then an explicit completion advances one period and keeps the audit trail',async()=>{
  await okSave(sample);
  const item=(await get(owner)).items.find(r=>r.title===sample.title);
  assert.equal(item.nextDue,'2026-02-28');
  assert.equal(item.alert,'overdue');
  assert.equal(item.responsible,sample.responsible);
  const pending={action:'submit',id:item.id,revision:item.revision,evidence:'Confirmation W',recordedOn:'2026-01-20'};
  assert.equal((await save(other,pending)).statusCode,404);
  assert.equal((await save(owner,{...pending,project:second})).statusCode,404);
  assert.equal((await save(owner,{...pending,evidence:''})).statusCode,400);
  await okSave(pending);
  const held=await getRow(item.id);
  assert.equal(held.status,'pending');
  assert.equal(held.expires,sample.expires);
  assert.equal((await save(owner,pending)).statusCode,409);
  const done={action:'complete',id:item.id,revision:held.revision,evidence:'Receipt Y',recordedOn:'2026-01-25',expires:held.nextDue,confirm:'yes'};
  for(const invalid of [{confirm:''},{recordedOn:'2099-01-01'},{recordedOn:'2026-01-01'},{expires:'2026-01-29'},{expires:''},{evidence:''}]){
    assert.equal((await save(owner,{...done,...invalid})).statusCode,400);
  }
  const both=await Promise.all([save(owner,done),save(owner,done)]);
  assert.deepEqual(both.map(r=>r.statusCode).sort(),[303,409]);
  const renewed=await getRow(item.id);
  assert.equal(renewed.nextDue,'2026-03-31');
  assert.equal(renewed.status,'scheduled');
  assert.equal(renewed.expires,'2026-02-28');
  const data=await get(owner);
  assert.equal(data.history[0].old_expires,'2026-01-31');
  assert.equal(data.history[0].recorded_on,'2026-01-25');
  assert.equal(data.history[1].action,'submit');
  const html=await owner.browser.get(root+'?project='+owner.project+'&filter=recurring');
  assert.match(html.body,/Confirm next deadline/);
  assert.match(html.body,/2026-03-31/);
  const csv=await owner.browser.get(root+'/register.csv?project='+owner.project);
  assert.match(csv.body,/monthly/);
  const ics=await owner.browser.get(root+'/calendar.ics?project='+owner.project);
  assert.match(ics.body,/DTSTART;VALUE=DATE:20260228/);
  assert.doesNotMatch(ics.body,/20260331|RRULE/);
  assert.doesNotMatch(csv.body+ics.body,/Finance manager|Receipt Y|Private account notes/);
});
test('check source and schedule inputs, leap years, explicit adjustments and single filing closure',async()=>{
  for(const bad of [{cadence:'tomorrow'},{type:'fined'},{source:'javascript:evil'},{source:'https://user:password@secret.org/'},
    {source:'https://example.org/?token=abc'},{checked:'2050-12-01'},{expires:''},{status:'closed'}]){
    assert.equal((await save(owner,{...sample,...bad})).statusCode,400,JSON.stringify(bad));
  }
  await okSave({...sample,title:'Credential',type:'license',status:'active',expires:'2024-02-29',cadence:'annual'});
  const row=(await get(owner)).items.find(r=>r.title==='Credential');
  assert.equal(row.nextDue,'2025-02-28');
  const action={action:'complete',id:row.id,revision:row.revision,recordedOn:'2026-02-28',evidence:'Renewal proof',confirm:'yes'};
  assert.equal((await save(owner,{...action,action:'renew',expires:'2025-03-03'})).statusCode,400);
  await okSave({...action,expires:'2025-03-03'});
  assert.equal((await getRow(row.id)).nextDue,'2026-03-03');
  await okSave({...sample,title:'Final return',cadence:'none'});
  const final=(await get(owner)).items.find(r=>r.title==='Final return');
  await okSave({...action,id:final.id,revision:final.revision});
  const closed=await getRow(final.id);
  assert.equal(closed.status,'closed');
  assert.equal(closed.expires,null);
  assert.equal(closed.alert,'closed');
});
