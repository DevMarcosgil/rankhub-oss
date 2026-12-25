import {q} from '../db.js';
import {fmtDate} from '../field/store.js';
import {moveTasks,movePeople} from './lease-move-in.js';
import {cardAccess,steps} from './applications.js';
import {W} from './organizer.js';

// Only actionable dates and links. No applicant names, resident contact data or invoice amounts.
export async function agenda(ctx,properties,{from,to,completed}){
  const {scope:s,rights}=ctx;
  const names=new Map(properties.map(p=>[p.id,p.name]));
  if(!names.size) return [];
  const keys=[...W(s),[...names.keys()]];
  const range=[...keys,from,to];
  const events=[];
  function add(row,date,label,slug,params='',extra={}){
    const day=fmtDate(date);
    if(day&&day>=from&&day<=to&&names.has(row.property_id)) events.push({
      day,label,building:names.get(row.property_id),unit:row.unit_label,
      url:slug?'/pm/'+slug+'?project='+s.projectId+params:null,...extra,
    });
  }
  const tasks=await q(`SELECT t.id,t.property_id,t.title,t.due_on,t.claimed_by,t.completed_at,t.revision,u.name AS assignee
    FROM pm_calendar_tasks t LEFT JOIN users u ON u.id=t.claimed_by AND u.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=? AND t.property_id IN (?) AND t.due_on BETWEEN ? AND ?
      ${completed?'':'AND t.completed_at IS NULL'} ORDER BY t.id`,range);
  for(const task of tasks) add(task,task.due_on,task.title,null,'',{task});
  const values=await q(`SELECT v.property_id,v.record_id,v.date_value,f.label,f.record_type
    FROM pm_custom_values v JOIN pm_custom_fields f ON f.id=v.field_id
    AND f.workspace_id=v.workspace_id AND f.project_id=v.project_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.property_id IN (?) AND v.date_value BETWEEN ? AND ?
    AND f.kind='date' AND f.archived_at IS NULL${rights.leases?'':" AND f.record_type<>'lease'"}`,range);
  for(const v of values) add(v,v.date_value,v.label+' · '+v.record_type+' #'+v.record_id,'organizer',
    '&tab=fields&target='+v.record_type+':'+v.record_id);
  if(rights.leases){
    // A manual deadline replaces the default start date. Saving an empty date intentionally removes it.
    const leases=await q(`SELECT l.id,l.property_id,l.start_on,l.end_on,l.move_out_on,l.status,l.renewal_of_id,
      u.label AS unit_label FROM pm_leases l JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id
        AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      WHERE l.workspace_id=? AND l.project_id=? AND l.property_id IN (?) AND l.status IN ('active','notice','draft')
      AND (l.start_on BETWEEN ? AND ? OR l.end_on BETWEEN ? AND ? OR l.move_out_on BETWEEN ? AND ?
        OR EXISTS (SELECT 1 FROM pm_lease_move_in m WHERE m.workspace_id=l.workspace_id AND m.project_id=l.project_id
          AND m.lease_id=l.id AND m.task_state='open' AND m.due_on BETWEEN ? AND ?))`,
    [...range,from,to,from,to,from,to]);
    const saved=leases.length?await q(`SELECT lease_id,task_key,task_state,responsible,due_on FROM pm_lease_move_in
      WHERE workspace_id=? AND project_id=? AND lease_id IN (?)`,[...W(s),leases.map(l=>l.id)]):[];
    const byKey=new Map(saved.map(r=>[r.lease_id+':'+r.task_key,r]));
    for(const l of leases){
      const target='&id='+l.id;
      const prefix=l.status==='draft'?'Draft · ':'';
      add(l,l.start_on,prefix+(l.renewal_of_id?'Renewal starts':'Lease starts'),'lease',target);
      add(l,l.end_on,prefix+'Lease end','lease',target);
      add(l,l.move_out_on,'Move-out','lease',target);
      if(l.renewal_of_id||l.status==='notice') continue;
      for(const [key,label,person] of moveTasks){
        const update=byKey.get(l.id+':'+key);
        if(update&&update.task_state!=='open') continue;
        add(l,update?update.due_on:l.start_on,prefix+label+' · '+movePeople[update?.responsible||person],'lease',target);
      }
    }
  }
  if(rights.jobs){
    const inspections=await q(`SELECT i.id,i.property_id,i.performed_on,i.kind,u.label AS unit_label
      FROM pm_inspections i JOIN pm_units u ON u.id=i.unit_id AND u.property_id=i.property_id
        AND u.workspace_id=i.workspace_id AND u.project_id=i.project_id
      WHERE i.workspace_id=? AND i.project_id=? AND i.property_id IN (?) AND i.performed_on BETWEEN ? AND ?
        AND i.status='scheduled'`,range);
    for(const row of inspections) add(row,row.performed_on,'Inspection · '+row.kind.replaceAll('_',' '),'inspections');
    const turns=await q(`SELECT t.id,u.property_id,t.target_ready_on,u.label AS unit_label FROM pm_turnovers t
      JOIN pm_units u ON u.id=t.unit_id AND u.workspace_id=t.workspace_id AND u.project_id=t.project_id
      WHERE t.workspace_id=? AND t.project_id=? AND u.property_id IN (?) AND t.target_ready_on BETWEEN ? AND ?
        AND t.status NOT IN ('ready','leased')`,range);
    for(const row of turns) add(row,row.target_ready_on,'Turnover target','turns','&id='+row.id);
  }
  if(cardAccess(ctx)){
    const cards=await q(`SELECT id,property_id,follow_up_on,next_step FROM pm_applications
      WHERE workspace_id=? AND project_id=? AND property_id IN (?) AND follow_up_on BETWEEN ? AND ?
        AND stage NOT IN ('closed','drafted')`,range);
    for(const row of cards) add(row,row.follow_up_on,'Guest card #'+row.id+' · '+steps[row.next_step],'applications','&card='+row.id);
    const visits=await q(`SELECT id,property_id,starts_on,start_time FROM pm_vacancy_tours
      WHERE workspace_id=? AND project_id=? AND property_id IN (?) AND starts_on BETWEEN ? AND ?
        AND active_slot=0 AND application_id IS NOT NULL AND host_id=?`,[...range,s.userId]);
    for(const row of visits) add(row,row.starts_on,'Rental tour · '+row.start_time+' ET','leasing-desk','#visits');
  }
  if(rights.editLeases){
    const bookings=await q(`SELECT b.property_id,b.service_date,b.starts,a.name FROM pm_amenity_bookings b
      JOIN pm_amenities a ON a.id=b.amenity_id AND a.property_id=b.property_id
        AND a.workspace_id=b.workspace_id AND a.project_id=b.project_id
      WHERE b.workspace_id=? AND b.project_id=? AND b.property_id IN (?) AND b.service_date BETWEEN ? AND ?
        AND b.slot_key=0 AND b.canceled_at IS NULL`,range);
    for(const b of bookings){
      const time=[Math.floor(b.starts/60),b.starts%60].map(v=>String(v).padStart(2,'0')).join(':');
      add(b,b.service_date,'Reserved · '+b.name+' · '+time+' ET','amenities');
    }
  }
  return events.sort((a,b)=>a.day.localeCompare(b.day)||a.building.localeCompare(b.building)
    ||a.label.localeCompare(b.label)||String(a.url).localeCompare(String(b.url)));
}
