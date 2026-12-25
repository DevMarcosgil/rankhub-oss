import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { identity } from '../src/i18n.js';
import { pickerFor, pickerIds, replaceClassicTrigger, scopedFormRows, selectedFormFilter } from '../src/crm/workflow-form-picker.js';

const require = createRequire(import.meta.url);
const ejs = require(process.env.EJS_PATH || 'ejs');
const trigger = (value = '', type = 'form_submitted') => ({ type, filters: { form_id: value } });
const rows = [{ id: 7, title: 'Inspection' }, { id: 17, title: 'Estimate' }];
const field = (ids, mode = 'selected', type = 'form_submitted') => ({ workflow_form_source: 'form_submitted', workflow_form_mode: mode,
  workflow_form_ids: ids, trigger_type: type });
const local = async (ids) => rows.filter(row => ids.includes(String(row.id)));

test('flag off keeps ordinary and non-native pickers unchanged; saved multi-filter remains representable on rollback', async () => {
  const never = () => { throw Error('unexpected lookup'); };
  assert.equal(await pickerFor(trigger('7'), rows, false, never), null);
  assert.equal(await pickerFor(trigger('', 'facebook_lead_form_submitted'), rows, true, never), null);
  const unavailable = await pickerFor(trigger('7|17'), rows, false, never);
  assert.equal(unavailable.mode, 'preserve');
  await assert.rejects(() => selectedFormFilter(field(['7']), false, never), /picker is off/);
  assert.equal((await selectedFormFilter(field(undefined, 'preserve'), false, never)).mode, 'preserve');
});

test('older saved IDs are restored by scoped lookup; missing/malformed saved data is protected, not broadened', async () => {
  for (const type of ['form_submitted','survey_submitted','quiz_submitted']) {
    const found = await pickerFor(trigger('7|88',type), rows, true, async (ids) => {
      assert.deepEqual(ids,['88']); return [{id:88,title:'Old active form'}];
    });
    assert.deepEqual(found.selected,['7','88']);
    assert.equal(found.options.at(-1).id,88);
  }
  assert.deepEqual(await pickerFor(trigger('7|99'),rows,true,async()=>[]),{mode:'preserve'});
  assert.deepEqual(await pickerFor(trigger('7|bad'),rows,true,async()=>[]),{mode:'preserve'});
  const preserved = replaceClassicTrigger(trigger('7|99'), 'form_submitted', { form_id:'10', terms_accepted:'yes' },
    await selectedFormFilter(field(undefined,'preserve'),true,local));
  assert.deepEqual(preserved.filters,{ form_id:'7|99',terms_accepted:'yes' });
});

test('select dedupes and joins canonical IDs; rejects malformed, unsafe, oversized, unavailable or empty selected input', async () => {
  assert.deepEqual(pickerIds(['7','17','7']),['7','17']);
  assert.deepEqual(pickerIds(7),['7']);
  for (const invalid of ['', '01','7|17','1.0','0','-7','9007199254740993',{},null,['7',['17']]]) assert.throws(()=>pickerIds(invalid),/valid form IDs/);
  assert.throws(()=>pickerIds(Array.from({length:41},()=>1)),/Too many/);
  assert.throws(()=>pickerIds(Array.from({length:20},(_,i)=>10_000_000+i)),/fit the saved filter/);
  assert.equal((await selectedFormFilter(field(['7',17,'7']),true,local)).value,'7|17');
  await assert.rejects(() => selectedFormFilter(field(['7','999']),true,local), /no longer available/);
  await assert.rejects(() => selectedFormFilter(field(undefined),true,local), /Select at least one form/);
});

test('lookups parameterize workspace and project; Any or changing trigger never carries unintended IDs', async () => {
  const rows = await scopedFormRows(async (sql,args) => {
    assert.match(sql,/WHERE workspace_id=\? AND project_id=\? AND id IN \(\?,\?\)/);
    assert.deepEqual(args,[11,13,7,17]); return [{id:7},{id:17}];
  }, {workspaceId:11,projectId:13}, ['7','17']);
  assert.deepEqual(rows,[{id:7},{id:17}]);
  const never = ()=>{throw Error('unexpected lookup');};
  const any = await selectedFormFilter(field(['7','17'],'any'),true,never);
  assert.deepEqual(replaceClassicTrigger(trigger('7|17'),'form_submitted',{form_id:'7',terms_accepted:'no'},any),{type:'form_submitted',filters:{terms_accepted:'no'}});
  const switchTo = await selectedFormFilter(field(['7','17'],'selected','survey_submitted'),true,never);
  assert.deepEqual(replaceClassicTrigger(trigger('7|17'),'survey_submitted',{form_id:'7'},switchTo),{type:'survey_submitted',filters:{}});
  assert.throws(() => replaceClassicTrigger(trigger('7','quiz_submitted'),'form_submitted',{},any),/saved trigger changed/);
  assert.deepEqual(replaceClassicTrigger(trigger('7'),'form_submitted',{form_id:'17'},null),trigger('17'));
});

const path = new URL('../views/tools/crm-workflows.ejs',import.meta.url);
const template = readFileSync(path,'utf8').match(/<section class="panel"><h3>Trigger<\/h3>[\s\S]*?<\/section>/)[0];
const render = (mode) => ejs.render(template,{tr:identity,base:'/crm/workflows',hidden:'',w:{id:9,revision:5},def:{trigger:trigger('7|17')},tlabel:t=>t,
  x:{canManage:true, catalogue:{triggers:[{key:'form_submitted',label:'Form submitted',status:'live'}]}, triggerFilters:{form_submitted:['form_id','terms_accepted']}, forms:rows, classicFormPicker:mode}});

test('real EJS classic editor renders multiple checked native inputs, explicit Any and locked legacy fallback', () => {
  const edit=render({mode:'edit',options:rows,selected:['7','17']});
  assert.match(edit,/name="workflow_form_ids" value="7" checked/);
  assert.match(edit,/name="workflow_form_ids" value="17" checked/);
  assert.match(edit,/name="workflow_form_mode" value="any"/);
  assert.match(edit,/name="workflow_form_mode" value="selected" checked/);
  assert.match(edit,/name="f_terms_accepted"/);
  assert.match(edit,/name="revision" value="5"/);
  assert.doesNotMatch(edit,/name="f_form_id"/);
  const locked=render({mode:'preserve'});
  assert.match(locked,/Saved form choices are kept/);
  assert.match(locked,/name="workflow_form_mode" value="preserve"/);
  assert.doesNotMatch(locked,/type="checkbox"/);
  assert.match(render(null),/<select name="f_form_id"/);
});
