import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { identity } from '../src/i18n.js';

const require = createRequire(import.meta.url);
const ejs = require(process.env.EJS_PATH || 'ejs');
const source = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const partial = source('views/partials/field-job-document-actions.ejs');
const job = { id: 42, contact_id: 43 };
const header = (changes = {}) => ejs.render(partial, { tr: identity, pid: 7, j: job, allow: true, ...changes });
const templates = source('views/tools/crm-payments.ejs');
const draftMarkup = templates.match(/<details[^>]*id="document-draft-form"[\s\S]*?<\/details>/)[0];
const draft = (changes = {}) => ejs.render(draftMarkup, {
  tr: identity, kind: 'invoice', base: '/field/payments', hidden: '',
  x: { adding: true, job, contacts: [{id: 43, name: 'Fixture contact'}], jobs: [{...job, job_code:'Fixture job'}], ...changes }
});

test('selected Field job links open existing estimate/invoice composers with matching job, no action or POST', () => {
  const html = header();
  assert.match(html, /<nav[^>]+aria-label="Job document actions"/);
  const urls = [...html.matchAll(/href="([^"]+)"/g)].map((m) => new URL(m[1].replaceAll('&amp;', '&'), 'https://fixture.invalid'));
  assert.deepEqual(urls.map((url) => url.searchParams.get('tab')), ['estimates', 'invoices']);
  for (const url of urls) {
    assert.equal(url.pathname, '/field/payments');
    assert.equal(url.hash, '#document-draft-form');
    assert.equal(url.searchParams.get('project'), '7');
    assert.equal(url.searchParams.get('job'), '42');
    assert.equal(url.searchParams.get('from_job'), '1');
    assert.equal(url.searchParams.get('add'), '1');
    assert.equal(url.searchParams.has('action'), false);
  }
  assert.doesNotMatch(html, /<form|<script/);
  const jobView = source('views/tools/field-job.ejs');
  assert.match(jobView, /field-job-document-actions\.ejs.{0,100}P\.money_edit && P\.money_view && !x\.money_hidden/);
  assert.ok(jobView.indexOf('field-job-document-actions.ejs') < jobView.indexOf('class="field-job-admin"'));
});

test('read-only, archived and trashed jobs hide controls; no customer gets useful guidance', () => {
  for (const override of [{allow:false}, {j:{...job,archived_at:'timestamp'}}, {j:{...job,deleted_at:'timestamp'}}]) {
    assert.doesNotMatch(header(override), /<nav|\/field\/payments/);
  }
  const noContact = header({j:{...job,contact_id:null}});
  assert.match(noContact, /Add a customer to this job/);
  assert.doesNotMatch(noContact, /<a/);
});

test('the existing draft POST remains explicit and preselects the same job/customer; stale job cannot submit an unrelated draft', () => {
  const html = draft();
  assert.match(html, /id="document-draft-form"[^>]*open/);
  assert.match(html, /method="post" action="\/field\/payments"/);
  assert.match(html, /name="action" value="create-document"/);
  assert.match(html, /name="contact_id"[\s\S]*?value="43" selected/);
  assert.match(html, /name="field_job_id"[\s\S]*?value="42" selected/);
  const unavailable = draft({jobDraftUnavailable:true});
  assert.match(unavailable, /This job is no longer available/);
  assert.doesNotMatch(unavailable, /create-document/);
});

const tool = source('src/tools/crm-payments.js');
const pickerSnippet = tool.slice(tool.indexOf('  const onlyJobs = await team.jobFilterSql'), tool.indexOf('  // The customer list stops'));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const readPicker = new AsyncFunction('q','one','team','s','notTrashed','extra','b','req','tab', pickerSnippet);
async function picker({ rows = [], fallback, base = '/field/payments', method = 'GET', tab = 'invoices', id = '42', from = '1', adding = true } = {}) {
  const calls=[];
  const extra = {base,adding};
  await readPicker(async (...args) => { calls.push(args); return [...rows]; },
    async (...args)=>{calls.push(args); return fallback || null;},
    {jobFilterSql: async()=>({sql:' AND j.id IN (?)',args:[42]})},
    {workspaceId:18,projectId:7}, async()=> ' AND j.deleted_at IS NULL', extra,
    {job:id,from_job:from},{method},tab);
  return {extra,calls};
}
test('explicit older job fallback preserves workspace/project, assigned access and active-job filters', async () => {
  const {extra,calls} = await picker({rows:[{id:999}],fallback:job});
  assert.equal(extra.job,job);
  assert.deepEqual(extra.jobs,[job,{id:999}]);
  assert.equal(extra.jobDraftUnavailable,false);
  assert.equal(calls.length,2);
  assert.match(calls[1][0], /j\.workspace_id=\? AND j\.project_id=\? AND j\.archived_at IS NULL AND j\.deleted_at IS NULL AND j\.id IN \(\?\) AND j\.id=\? LIMIT 1/);
  assert.deepEqual(calls[1][1],[18,7,42,42]);
  assert.equal((await picker({rows:[job]})).calls.length,1);
});
test('unavailable target never falls back to a generic draft; old GETs and all POSTs keep the original picker behavior', async () => {
  for (const change of [{}, {fallback:{id:42,contact_id:null}}, {id:'NaN'}, {id:'9007199254740993'}]) {
    const {extra}=await picker(change);
    assert.equal(extra.jobDraftUnavailable,true);
  }
  for (const change of [{from:undefined,adding:false},{base:'/crm/payments'},{method:'POST'},{tab:'credits'},{from:'0'}]) {
    const {extra,calls}=await picker(change);
    assert.equal(extra.jobDraftUnavailable,undefined);
    assert.equal(calls.length,1);
  }
});
