import assert from 'node:assert/strict';
import { test } from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { FAQ_BANK_MAX_BYTES, FAQ_BANK_MAX_ROWS, manageFaqBank } from '../src/seo/aiseo-faq-bank.js';
import { aiseoWorkbench } from '../src/tools/aiseo-workbench.js';

const projectId = 26;
const entry = { question:'Do you repair metal roofs?', answer:'We repair standing seam roofs.\nSpecific conditions are assessed on site.', evidence:'Approved repair policy ref 12' };
const bank = (overrides = {}) => JSON.stringify({version:1,projectId:String(projectId),entries:[entry],...overrides});
const manage = (fields = {}) => manageFaqBank({projectId,...fields});

test('adds one canonical answer and reuses exactly the entered answer without evidence in each draft', () => {
  const result = manage({action:'add',entry});
  assert.equal(result.status,'faq-ready');
  assert.deepEqual(result.entries,[entry]);
  assert.deepEqual(JSON.parse(result.bankJson),JSON.parse(bank()));
  for (const draft of Object.values(result.drafts)) {
    assert.ok(draft.endsWith(entry.answer));
    assert.ok(draft.includes(entry.question));
    assert.ok(!draft.includes(entry.evidence));
  }
  assert.deepEqual(manage({serialized:result.bankJson}).entries,[entry]);
});

test('does not overwrite an existing answer through a normalized duplicate add', () => {
  const result = manage({
    serialized:bank(), action:'add', entry:{...entry,question:'ＤＯ you REPAIR metal-roofs ?!',answer:'No.'},
  });
  assert.equal(result.status,'faq-needs-review');
  assert.match(result.issues[0],/already exists/);
  assert.deepEqual(result.entries,[entry]);
});

test('explicit replace and remove target only a normalized question and sync every draft', () => {
  const newEntry = {...entry, answer:'We inspect standing seam roofs.'};
  const replaced = manage({serialized:bank(),action:'replace',existingQuestion:'DO YOU REPAIR METAL ROOFS',entry:newEntry});
  assert.ok(Object.values(replaced.drafts).every(text => text.endsWith(newEntry.answer)));
  const rejected = manage({serialized:bank(),action:'remove',existingQuestion:'Does the project take calls?'});
  assert.equal(rejected.entries.length,1);
  const removed = manage({serialized:replaced.bankJson,action:'remove',existingQuestion:entry.question});
  assert.equal(removed.status,'faq-ready');
  assert.deepEqual(removed.entries,[]);
  assert.deepEqual(removed.drafts,{website:'',GBP:'',video:''});
});

test('requires evidence and keeps old bank when a proposed replacement or rename conflicts', () => {
  const second = {...entry,question:'Do you offer inspections?'};
  const result = manage({serialized:bank({entries:[entry,second]}),action:'replace',existingQuestion:entry.question,entry:second});
  assert.equal(result.status,'faq-needs-review');
  assert.deepEqual(result.entries,[entry,second]);
  for (const bad of [{...entry,evidence:''},{...entry,question:'???'},{...entry,question:'line one\nline two'},{...entry,answer:'ñ'.repeat(676)}]) {
    const rejected = manage({action:'add',entry:bad});
    assert.equal(rejected.status,'faq-needs-review');
    assert.equal(rejected.entries.length,0);
  }
});

test('rejects malformed, unsupported, cross-project, duplicate, oversize and partial imports without emitting bank or drafts', () => {
  for (const serialized of [
    '{', bank({version:2}), bank({projectId:'99'}), bank({extra:[]}), bank({entries:{}}),
    bank({entries:[entry,{...entry,question:'Do You Repair Metal Roofs'}]}),
    bank({entries:[{question:'Question?'}]}), 'x'.repeat(FAQ_BANK_MAX_BYTES+1),
    bank({entries:Array.from({length:FAQ_BANK_MAX_ROWS+1},(_, i) => ({...entry,question:'Question '+i+'?'}))}),
  ]) {
    const result = manage({serialized});
    assert.equal(result.status,'faq-invalid');
    assert.deepEqual(result.entries,[]);
    assert.equal(result.bankJson,undefined);
    assert.equal(result.drafts,undefined);
  }
});

const project = {id:projectId,name:'FAQ sandbox'};
const render = (vm, selected = project) => ejs.renderFile('views/tools/aiseo-workbench.ejs',{tr,vm,project:selected});
const post = (fields, selected = project) => aiseoWorkbench({project:selected, req:{method:'POST',body:{tab:'faq',action:'analyze',...fields},query:{}}});

test('workbench supports add/import and escapes content even within text areas', async () => {
  const answer = 'No </textarea><script>unsafe()</script> records.';
  const vm = await post({faqAction:'add',faqQuestion:'Where are the records?',faqAnswer:answer,faqEvidence:'Public policy'});
  assert.equal(vm.extra.result.status,'faq-ready');
  const html = await render(vm);
  assert.match(html,/faq-copy-website/);
  assert.match(html,/faq-copy-GBP/);
  assert.match(html,/faq-copy-video/);
  assert.match(html,/&lt;\/textarea&gt;&lt;script&gt;unsafe/);
  assert.doesNotMatch(html,/<script>unsafe/);
  assert.equal((await post({faqBank:vm.extra.fields.faqBank})).extra.result.entries[0].answer,answer);
  assert.equal((await post({faqBank:vm.extra.fields.faqBank},{id:21})).extra.result.status,'faq-invalid');
  assert.equal((await post({faqBank:vm.extra.fields.faqBank},null)).extra.result,null);
});

test('workbench retains rejected edits and suppresses channel copies until the conflict is resolved', async () => {
  const vm = await post({faqAction:'add',faqQuestion:entry.question,faqAnswer:'Conflicting answer',faqEvidence:entry.evidence,faqBank:bank()});
  assert.equal(vm.extra.result.status,'faq-needs-review');
  assert.equal(vm.extra.fields.faqAnswer,'Conflicting answer');
  assert.equal(vm.extra.fields.faqBank,bank());
  const html = await render(vm);
  assert.match(html,/already exists/);
  assert.doesNotMatch(html,/faq-copy-website/);
});
