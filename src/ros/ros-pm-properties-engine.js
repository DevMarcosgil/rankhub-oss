// Pure property model shared by the ROS page and /api/ros/v2/pm/properties.
export const WORK_ORDER_PRIORITIES = Object.freeze(['routine', 'urgent', 'emergency']);
const validId = v => ['string','number'].includes(typeof v) && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v));
const invalid = error => ({ valid:false, error });

export function validateWorkOrderQuickPayload(input = {}) {
  if (!input || !validId(input.project)) return invalid('Choose a business first.');
  if (!validId(input.property_id)) return invalid('Choose a property.');
  const unit = input.unit_id;
  const label = input.unit_label ?? '';
  if (unit != null && unit !== '' && !validId(unit)) return invalid('Choose a valid unit.');
  if (typeof label !== 'string' || label.length>40 || (unit && label.trim())) return invalid('Choose one unit by ID or label.');
  if (typeof input.title !== 'string' || input.title.trim().length<3 || input.title.trim().length>160)
    return invalid('Describe the repair in 3 to 160 characters.');
  const notes = input.notes ?? '';
  if (typeof notes !== 'string' || notes.length>500) return invalid('Use at most 500 characters for the notes.');
  const nte = input.nte ?? '';
  if (!['string','number'].includes(typeof nte) || String(nte).length>32) return invalid('Enter a spending limit in dollars.');
  let priority = typeof input.priority==='string' ? input.priority.trim().toLowerCase() : input.priority == null ? 'routine' : '';
  // Earlier ROS clients used "soon" and "high". Both need the urgent response target.
  if (priority==='soon' || priority==='high') priority='urgent';
  if (!WORK_ORDER_PRIORITIES.includes(priority)) return invalid('Choose routine, urgent or emergency.');
  return {
    valid:true,error:null,payload:{
      project:Number(input.project), property_id:Number(input.property_id),
      unit_id:unit ? Number(unit) : null, unit_label:label.trim(),
      title:input.title.trim(),priority,notes:notes.trim(),nte:String(nte).trim(),
    },
  };
}

export function buildPropertyListViewModel({properties=[],units=[],openWorkOrders=[],waitingRequests=[],searchQuery='',projectId=null,canViewJobs=true}={}) {
  const id = validId(projectId) ? Number(projectId) : null;
  const query = typeof searchQuery==='string' ? searchQuery.trim().slice(0,100) : '';
  const term = query.toLowerCase();
  const matches = text => String(text || '').toLowerCase().includes(term);
  const rows = list => Array.isArray(list) ? list.filter(row => row && (row.project_id == null || Number(row.project_id)===id)) : [];
  const props = new Map();
  for (const p of rows(properties)) {
    if (!validId(p.id)) continue;
    props.set(Number(p.id),{
      id:Number(p.id), name:p.name || p.address || 'Property', address:p.address || '', owner_name:p.owner_name || '',
      units:[],unit_count:0,open_work_orders_count:0,waiting_requests_count:0,ready:false,
      setup_required:p.setup_required===true,
      href:'/pm/property?id='+Number(p.id),
    });
  }
  for(const u of rows(units)) {
    const card = props.get(Number(u.property_id));
    if (!card || !validId(u.id)) continue;
    card.units.push({id:Number(u.id),label:u.label || '',status:u.status || ''});
    card.unit_count++;
    card.ready=!card.setup_required;
  }
  const matchesProperty = new Set();
  for(const card of props.values()) {
    if (!term || [card.name,card.address,card.owner_name].some(matches)) matchesProperty.add(card.id);
  }
  const visible = new Set(matchesProperty);
  for(const card of props.values()) if(card.units.some(u=>matches(u.label))) visible.add(card.id);

  const waiting = [];
  for(const request of rows(waitingRequests)) {
    const card = props.get(Number(request.property_id));
    if (!card || !validId(request.id)) continue;
    card.waiting_requests_count++;
    if (!matchesProperty.has(card.id) && ![request.category_label,request.unit_label,'#'+request.id].some(matches)) continue;
    visible.add(card.id);
    waiting.push({...request,property_name:card.name});
  }

  const orders = [];
  for(const wo of rows(openWorkOrders)) {
    const card = props.get(Number(wo.property_id));
    if (!card || !validId(wo.id)) continue;
    // Property cards always show the full count. The order list may match only one unit.
    card.open_work_orders_count++;
    if(!matchesProperty.has(card.id) && ![wo.title,wo.unit_label,'#'+wo.id].some(matches)) continue;
    visible.add(card.id);
    orders.push({
      ...wo, property_name:card.name, title:wo.title || 'Work order #'+wo.id,
      href:canViewJobs && validId(wo.job_id) && id ? '/ros/jobs/'+Number(wo.job_id)+'?project='+id : null,
    });
  }
  const cards=[...props.values()].filter(c=>visible.has(c.id));
  const repairs=orders.concat(waiting);
  return {
    project_id:id, title:'Properties', count:cards.length, total_properties:props.size, cards,
    query, open_work_orders:orders, waiting_requests:waiting, overdue_count:repairs.filter(w=>w.overdue).length,
    emergency_count:repairs.filter(w=>w.priority==='emergency').length,
    stays_in_ros:true,
  };
}
