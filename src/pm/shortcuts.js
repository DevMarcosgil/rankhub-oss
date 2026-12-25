import {one,q} from '../db.js';
import {fail} from '../crm/store.js';

const keys=s=>[s.workspaceId,s.projectId,s.userId];
const conflict=()=>fail(409,'Your shortcuts changed in another window. Review the current choices and save again.');
export async function loadShortcuts(s,groups){
  // The ROS-only work orders link stays in the directory. Each saved choice
  // must have a stable route shared by both shells.
  const choices=groups.flatMap(([heading,items])=>items.filter(item=>item&&item[0]).map(([slug,label,,extra])=>({
    key:slug==='leases'&&extra==='&queue=scheduled'?'scheduled-renewals':slug,heading,label,slug,extra,
  })));
  const prefs=await one('SELECT choices,revision FROM pm_shortcuts WHERE workspace_id=? AND project_id=? AND user_id=?',keys(s));
  const saved=(prefs?.choices||'').split(',');
  const slots=Array.from({length:4},(_,i)=>choices.find(c=>c.key===saved[i])||null);
  return {choices,slots,revision:prefs?.revision||0,problem:null};
}

export async function saveShortcuts(s,input,model){
  if(input.action!=='shortcuts'||typeof input.revision!=='string'||!/^(0|[1-9]\d{0,9})$/.test(input.revision))
    fail(400,'Choose your shortcuts and save again.');
  const values=model.slots.map((_,i)=>input['slot'+(i+1)]);
  if(values.some(v=>v!==''&&!model.choices.some(c=>c.key===v))||new Set(values.filter(Boolean)).size!==values.filter(Boolean).length)
    fail(400,'Choose each available shortcut once. Select None for empty spaces.');
  if(Number(input.revision)!==model.revision)conflict();
  const args=[values.join(','),...keys(s)];
  if(model.revision){
    const result=await q(`UPDATE pm_shortcuts SET choices=?,revision=revision+1
      WHERE workspace_id=? AND project_id=? AND user_id=? AND revision=?`,[...args,model.revision]);
    if(!result.affectedRows)conflict();
  }else{
    try{ await q('INSERT INTO pm_shortcuts (choices,workspace_id,project_id,user_id) VALUES (?,?,?,?)',args); }
    catch(error){ if(error.errno===1062)conflict();throw error; }
  }
}
