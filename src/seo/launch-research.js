import { fail } from '../crm/store.js';

function text(v, max) {
  if (typeof v!=='string' || v.length>max || /[\x00-\x1f<>]/.test(v)) fail(400,'Use a valid source and short, plain-text observation.');
  return v.trim();
}
export async function saveObservation(db,s,queries,input) {
  if (!['number','string'].includes(typeof input.query) || !/^\d+$/.test(input.query) || !queries[+input.query]) fail(400,'Choose a current search phrase.');
  const args=[s.workspaceId,s.projectId,queries[+input.query].term];
  if (input.action==='forget') {
    await db.run('DELETE FROM seo_launch_observations WHERE workspace_id=? AND project_id=? AND query_text=?',args);
    return;
  }
  const source=text(input.source,500);
  let u;
  try { u=new URL(source); } catch {}
  if (u?.protocol!=='https:' || u.username || u.password || !u.hostname.includes('.') || /\.\d+$/.test(u.hostname)) {
    fail(400,'Add an HTTPS source without login details.');
  }
  const observed=text(input.observed,10);
  const date=new Date(observed+'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(observed) || observed<'1990-01-01' || !Number.isFinite(+date) ||
      date.toISOString().slice(0,10)!==observed || date>Date.now()) fail(400,'Use a real observation date up to today.');
  const note=text(input.note??'',350);
  const volume=input.volume==null || input.volume==='' ? null : input.volume;
  if (volume!==null && (!['string','number'].includes(typeof volume) || !/^\d{1,9}$/.test(volume))) fail(400,'Enter a whole monthly volume or leave it blank.');
  if (volume===null && !note) fail(400,'Add a finding or a measured volume.');
  await db.run(`INSERT INTO seo_launch_observations (workspace_id,project_id,query_text,observed_on,source,volume,note,author_id)
    VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE observed_on=VALUES(observed_on),source=VALUES(source),
    volume=VALUES(volume),note=VALUES(note),author_id=VALUES(author_id)`,[...args,observed,source,volume,note,s.userId]);
}

// A new area or service must not inherit an observation from another market.
export async function researchState(db,s,queries) {
  if (!queries.length) return [];
  const rows=await db.all(`SELECT query_text,DATE_FORMAT(observed_on,'%Y-%m-%d') AS observed,volume,source,note
    FROM seo_launch_observations WHERE workspace_id=? AND project_id=? AND query_text IN (${queries.map(()=>'?').join(',')})`,
    [s.workspaceId,s.projectId,...queries.map(q=>q.term)]);
  // A tracker estimate is distinct from an observation. Keep every location
  // and device separate. A saved keyword with no volume is still unmeasured.
  const tracked=await db.all(`SELECT k.keyword,k.device,k.volume,k.location_code,k.loc_name
    FROM projects p JOIN keywords k ON k.project_id=p.id
    WHERE p.workspace_id=? AND p.id=? AND k.keyword IN (${queries.map(()=>'?').join(',')})
    ORDER BY k.id DESC LIMIT 120`,[s.workspaceId,s.projectId,...queries.map(q=>q.term)]);
  return queries.map(q=>({...q,evidence:rows.find(r=>r.query_text===q.term)||null,
    tracked:tracked.filter(k=>k.keyword.toLowerCase()===q.term.toLowerCase()).slice(0,5)}));
}

export function researchSummary(queries) {
  const recorded=queries.filter(q=>q.evidence);
  const ranked=recorded.filter(q=>q.evidence.volume!==null).sort((a,b)=>b.evidence.volume-a.evidence.volume);
  const top=ranked.find(q=>q.evidence.volume>0);
  const next=queries.find(q=>!q.evidence);
  const measured=queries.find(q=>q.tracked.some(t=>t.volume>0));
  const action=top ? 'Test “'+top.term+'” on your '+top.page.toLowerCase()+'. Ask a buyer if that wording matches their need.'
    : measured ? 'Review the tracked estimate for “'+measured.term+'”. Check whether the recorded location covers your market.'
    : next ? 'Check “'+next.term+'”. Compare the first local providers and record what they offer.'
    : 'Ask three potential buyers how they would look for help. Check their exact language before making a paid plan.';
  return {researched:recorded.length,total:queries.length,withVolume:ranked.length,action,
    basis:'Owner-recorded observations for these phrases. Compare volumes only for matching sources, locations, dates and devices.'};
}
