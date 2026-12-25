import assert from 'node:assert/strict';
import { test } from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { aiseoWorkbench } from '../src/tools/aiseo-workbench.js';
import { getTool } from '../src/tools/registry.js';
import { findTool } from '../src/ia.js';

const project = { id: 12, name: 'Mock <roof> project', domain: 'example.com' };
const post = (tab, fields = {}) => aiseoWorkbench({project, req:{method:'POST', body:{tab,action:'analyze', ...fields}, query:{}}});
const render = (vm, selected = project) => ejs.renderFile('views/tools/aiseo-workbench.ejs',{tr,vm,project:selected});

test('tool registration and navigation match the SEO information architecture', async () => {
  assert.equal(findTool('seo','ai-evidence-workbench').tool.title,'AI SEO Evidence Workbench');
  assert.equal(getTool('seo/ai-evidence-workbench').handler,aiseoWorkbench);
  const vm = await aiseoWorkbench({project,req:{method:'GET',query:{tab:'answers',action:'analyze',html:'not evidence'}}});
  assert.equal(vm.extra.result,null);
  const html = await render(vm);
  assert.match(html, /View Page Source/);
  assert.ok(html.includes('/api/v1/tools/seo/ai-evidence-workbench'), 'standalone view links to its own API');
  assert.match(await render(vm,null),/Select a project/);
});

test('HTML evidence POST reports missing phrases, escapes user text, and drops source HTML', async () => {
  const vm = await post('answers',{html:'<main><p>Roof leak repair</p><script>RAW_PRIVATE_MARKER</script></main>',expected:'Roof leak repair\n<img src=x onerror=alert(1)>'});
  assert.notEqual(vm.extra.result,null);
  assert.doesNotMatch(JSON.stringify(vm),/RAW_PRIVATE_MARKER/);
  assert.doesNotMatch(await render(vm),/<img src=x onerror/);
  assert.match(await render(vm),/What to do next/);
  assert.equal((await post('answers',{html:'x'.repeat(262145),expected:'Roof leak'})).extra.result,null);
});

test('assets require reviewed categories, not just an empty form', async () => {
  assert.match((await post('assets')).extra.error,/Review all three/);
  const vm = await post('assets',{reviewed:'1',guide_title:'Repair guide',guide_url:'/guide',guide_evidence:'Field photos and cases'});
  assert.equal(vm.extra.result.covered,1);
  assert.match(await render(vm),/Open Site Audit/);
});

test('an expected unmeasured engine is missing, not a zero; exact zero is retained', async () => {
  const stamp=new Date().toISOString().slice(0,10);
  const vm=await post('engines',{metric:'Brand mentions',cohort:'Common prompt panel','chatgpt_use':'1','chatgpt_ratePct':'0','chatgpt_sampleSize':'20','chatgpt_asOf':stamp,'chatgpt_source':'Saved prompt panel','google-ai_use':'1'});
  assert.deepEqual(vm.extra.result.rows.map(r=>[r.engine,r.ratePct,r.status]),[['google-ai',null,'missing'],['chatgpt',0,'measured']]);
  assert.match(await render(vm),/Not scored/);
});

test('scenario defaults to 80%, renders unknown projected totals and includes mitigation steps', async () => {
  const vm=await post('scenario',{affectedVisits:'80',affectedLeads:'10',source:'Quarter sources',period:'October through December'});
  assert.equal(vm.extra.result.lostVisits,64);
  assert.equal(vm.extra.result.projectedTotalVisits,null);
  const html=await render(vm);
  assert.match(html,/<dd>64<\/dd>/);
  assert.match(html,/<dd>Unknown<\/dd>/);
  assert.match(html,/Pick a mitigation/);
});

test('seasonal calendar calculates and renders a copyable draft with source evidence', async () => {
  const vm = await post('calendar',{trade:'Roof repair',region:'Central KY',calendar_0_label:'Gutter season',calendar_0_date:'2027-10-01',calendar_0_leadDays:'21',calendar_0_source:'Last fall’s enquiries',calendar_0_action:'Draft a gutter inspection checklist'});
  assert.equal(vm.extra.result.entries[0].publishDate,'2027-09-10');
  const html=await render(vm);
  assert.match(html,/2027-09-10/);
  assert.match(html,/Copy this calendar/);
});

test('engine-change review keeps pending evidence pending and allows copying the review', async () => {
  const vm = await post('changes',{month:'2026-11',change_0_engine:'Sample engine',change_0_date:'2026-11-15',change_0_observed:'One test answer moved the source list.',change_0_sourceUrl:'https://example.com/observation'});
  assert.equal(vm.extra.result.counts.pending,1);
  assert.equal(vm.extra.result.counts.verified,0);
  const html=await render(vm);
  assert.match(html,/Copy this review/);
  assert.match(html,/1 pending/);
  assert.match(html,/Saved prompt|saved prompt/);
});


test('citation backup draft requires operator evidence, stays scoped and renders copyable text', async () => {
  const input = {
    backup_0_engine: 'Sample engine', backup_0_prompt: 'Repair guide <tag>',
    backup_0_observedOn: '2026-11-15', backup_0_primaryUrl: 'https://example.com/guide',
    backup_0_backupUrl: 'https://www.example.com/checklist',
    backup_0_matchEvidence: 'Both explain the same repair checks.', backup_0_nextAction: 'Compare both checklists',
  };
  const vm = await post('backups', input);
  assert.equal(vm.extra.result.entries[0].status, 'candidate');
  const html = await render(vm);
  assert.match(html, /Copy this backup plan/);
  assert.match(html, /not proof that an engine will cite it/);
  assert.doesNotMatch(html, /Repair guide <tag>/);
  const rejected = await post('backups', {...input, backup_0_backupUrl:'https://another.example.net/checklist'});
  assert.equal(rejected.extra.result.status,'invalid');
  assert.equal(rejected.extra.result.entries.length,0);
});

test('reputation playbook renders verified correction and holds unverified claims', async () => {
  const input = {kind:'wrong-ai-fact',observedOn:'2026-11-15',surface:'AI answer',problem:'Old service area',evidence:'Saved capture',owner:'Operations'};
  const hold = await post('incident',{...input,verifiedFact:'Unverified fact'});
  assert.equal(hold.extra.result.status,'ready');
  assert.doesNotMatch(hold.extra.result.draft,/Unverified fact/);
  const correction = await post('incident',{...input,verifiedFact:'Official area is <City>',verificationSource:'Approved service-area page'});
  const html=await render(correction);
  assert.match(html,/Copy this draft for manual review/);
  assert.match(html,/Official area is &lt;City&gt;/);
  assert.doesNotMatch(html,/Official area is <City>/);
});

test('estimate evidence routes from the form to a price draft without echoing private row references', async () => {
  const observations = [1, 2, 3, 4, 5].map(i => ['PRIVATE' + i, '2025-11-05', 10000 * i, 2].join('\t')).join('\n');
  const vm = await post('price',{ city:'<Sample>', service:'Roof repair', start:'2025-11-01', end:'2025-11-30',
    unit:'square', source:'Approved example export', reviewed:'1', quantity:'4', observations });
  assert.equal(vm.extra.result.summary.typical,15000);
  assert.doesNotMatch(JSON.stringify(vm),/PRIVATE1/);
  const html = await render(vm);
  assert.match(html,/Historical estimate for 4/);
  assert.match(html,/\$600\.00/);
  assert.match(html,/Roof repair in &lt;Sample&gt;/);
  assert.doesNotMatch(html,/PRIVATE1/);
});

test('citation comparison and coverage render next actions and preserve measured zero', async () => {
  const citation = await post('citation', {page:'https://example.com/leaks', engine:'Google AI', query:'Leak repair',
    location:'Lexington EN', before:'2025-11-01', after:'2025-11-28', beforeState:'present', afterState:'absent',
    beforeSource:'Capture 1', afterSource:'Capture 2', reviewed:'1'});
  assert.match(await render(citation),/Prepare a citation backup/);
  const fields = {cohort:'November example panel'};
  for (const key of ['organic', 'ai', 'local', 'bing', 'apple', 'video']) {
    fields[key + '_success'] = '0';
    fields[key + '_count'] = '3';
    fields[key + '_source'] = 'Observed source <report>';
  }
  const coverage = await post('coverage', fields);
  assert.equal(coverage.extra.result.score,0);
  assert.match(await render(coverage),/0\/100/);
  assert.match(await render(coverage),/&lt;report&gt;/);
  delete fields.apple_count;
  assert.match(await render(await post('coverage', fields)),/Pending complete evidence/);
});

test('customer excerpts and local source reports become escaped, copyable drafts', async () => {
  const questions = await post('questions',{kind:'review', source:'Approved reviews', period:'November',
    reviewed:'1', excerpts:'internal-reference\tCan you repair <roof> flashing?'});
  const questionPage = await render(questions);
  assert.match(questionPage,/Can you repair &lt;roof&gt; flashing/);
  assert.match(questionPage,/Open the canonical FAQ bank/);
  assert.doesNotMatch(questionPage,/internal-reference/);
  const source = await post('source-report',{type:'permits', place:'<Sample County>', source:'Approved public export',
    start:'2025-11-01', end:'2025-11-28', reviewed:'1', limitations:'Roofing permits only', rows:'Re-roof\t7\nNew roof\t5'});
  assert.match(await render(source),/Combined: 12 permits/);
  assert.match(await render(source),/&lt;Sample County&gt;/);
});
