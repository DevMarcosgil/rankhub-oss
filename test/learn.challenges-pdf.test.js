import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from '@cantoo/pdf-lib';
import { challenges } from '../src/learn/challenges/catalog.js';
import { services } from '../src/learn/challenges/services.js';
import { realty } from '../src/learn/challenges/realty.js';
import { management } from '../src/learn/challenges/management.js';
import { debriefFor } from '../src/learn/challenges/debrief.js';
import { renderDebrief } from '../src/learn/challenges/debrief-pdf.js';

const engines={...services,...realty,...management};
for(const game of challenges)test(game.title+' exports its own fillable debrief and decision journal',async()=>{
  const engine=engines[game.id];
  let state=engine.start(17),board=engine.view(state);
  const journal=[];
  for(let n=0;!board.result && n<20;n++){
    const choice=board.choices[0];
    state=engine.step(state,choice.id);
    journal.push({title:board.title,choice:choice.id,label:choice.label,feedback:state.feedback});
    board=engine.view(state);
  }
  assert.ok(board.result);
  const entry={...game,href:'/ros/learn?project=1&tab=challenges&game='+game.id};
  const debrief=debriefFor(entry,5);
  assert.equal(debrief.href,entry.href+'&download=debrief&revision=5');
  assert.ok(debrief.prompts.every(p=>p.text.endsWith('?')));
  const file=await renderDebrief({...entry,journal,board,sessions:2,history:[{day:'2026-12-12'}],debrief,
    comparison:{score:board.result.score+1,choices:journal.map(()=>({choice:'other',label:'A different approach'}))}});
  const doc=await PDFDocument.load(file);
  assert.ok(doc.getPageCount()>=2&&doc.getPageCount()<=5);
  assert.ok(doc.getTitle().includes(game.title));
  const form=doc.getForm();
  assert.deepEqual(form.getFields().map(f=>f.getName()),['decision','evidence','review']);
  for(const field of form.getFields()){
    assert.ok(field.isMultiline());
    assert.equal(field.getMaxLength(),180);
    assert.equal(field.acroField.getWidgets().length,1);
    field.setText('Check '+field.getName());
  }
  const filled=await PDFDocument.load(await doc.save());
  for(const field of filled.getForm().getFields())assert.equal(field.getText(),'Check '+field.getName());
});
