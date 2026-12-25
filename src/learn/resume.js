// A small projection for the two game launchers. Neither the case state
// nor the decision log belongs in a launcher or a team summary.
import { pilotReminder } from './pilot-review.js';
import { q } from '../db.js';
import { challenges } from './challenges/catalog.js';

export async function experimentReminder({workspaceId,projectId,userId}){
  // Project only the start date and existence of the four weekly entries.
  const [row]=await q(`SELECT JSON_UNQUOTE(JSON_EXTRACT(r.progress,'$.active.startDay')) AS startDay,
    JSON_TYPE(JSON_EXTRACT(r.progress,'$.active.entries[0]')) AS week1,
    JSON_TYPE(JSON_EXTRACT(r.progress,'$.active.entries[1]')) AS week2,
    JSON_TYPE(JSON_EXTRACT(r.progress,'$.active.entries[2]')) AS week3,
    JSON_TYPE(JSON_EXTRACT(r.progress,'$.active.entries[3]')) AS week4
    FROM ros_learning_records r
    JOIN users u ON u.id=r.user_id AND u.workspace_id=r.workspace_id AND u.role='owner' AND u.deactivated_at IS NULL
    JOIN workspace_members m ON m.workspace_id=r.workspace_id AND m.user_id=u.id AND m.role='owner'
    JOIN projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id
    JOIN workspaces w ON w.id=r.workspace_id AND w.delete_requested_at IS NULL
    WHERE r.workspace_id=? AND r.project_id=? AND r.user_id=? AND r.track='market-pilot'
      AND JSON_TYPE(JSON_EXTRACT(r.progress,'$.active'))='OBJECT'
      AND JSON_LENGTH(JSON_EXTRACT(r.progress,'$.active.entries'))=4`,[workspaceId,projectId,userId]);
  if(!row)return null;
  return pilotReminder(row.startDay,[row.week1,row.week2,row.week3,row.week4].map(type=>type==='OBJECT'),
    new Date().toISOString().slice(0,10));
}

export async function gameShelf(scope,showMarket){
  const rows=await q(`SELECT track,
    JSON_UNQUOTE(JSON_EXTRACT(progress,'$.run.finished')) finished,
    JSON_UNQUOTE(JSON_EXTRACT(progress,'$.wins')) wins,
    JSON_UNQUOTE(JSON_EXTRACT(progress,'$.state.month')) played,
    JSON_UNQUOTE(JSON_EXTRACT(progress,'$.state.setup.turns')) turns
    FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=?
      AND (track LIKE 'quick-%' OR (track='market' AND ?=1))
    ORDER BY changed_at DESC,track`,[scope.workspaceId,scope.projectId,scope.userId,Number(!!showMarket)]);
  const saved=rows.find(r=>r.track==='market');
  const campaign=saved?{played:Number(saved.played),turns:Number(saved.turns)}:null;
  let recent=null,won=0,started=0;
  for(const row of rows){
    const game=challenges.find(g=>row.track==='quick-'+g.id);
    if(!game)continue;
    if(Number(row.wins)>0)won++;
    if(row.finished==='false'||row.finished==='0'){
      started++;
      if(!recent)recent={id:game.id,title:game.title};
    }
  }
  const reminder=showMarket?await experimentReminder(scope):null;
  return {campaign,reminder,recent,won,started,total:challenges.length};
}
