// Use the same route and field tables as the REST handlers and MCP catalog.
// The event check-in row exists only when the server registered that option.
import { config } from '../config.js';
import { AFFILIATE_SPEC,affiliateToolsEnabled } from './affiliate-spec.js';
import { EVENT_SPEC,eventToolsEnabled } from './event-spec.js';
import { AFFILIATE_STATUSES,CAMPAIGN_STATUSES,COMMISSION_STATUSES,EVENTS,KINDS } from '../crm/affiliate-rules.js';
import { EVENT_STATUSES,MAX_TICKETS } from '../crm/event-rules.js';

const id={type:'integer',minimum:1},num={type:'integer',minimum:0},bool={type:'boolean'};
const text={type:'string'},optional={type:['string','null']},instant={type:'string',format:'date-time'};
const cap={type:['integer','null'],minimum:1,maximum:999999};
const values=choices=>({type:'string',enum:choices});
const obj=(properties={},required=[])=>({type:'object',properties,...(required.length?{required}:{})});
const rows=(items,maxItems)=>({type:'array',items,...(maxItems?{maxItems}:{})});
const totals={pending_cents:num,approved_cents:num,paid_cents:num};
const member={id,code:text,status:values(AFFILIATE_STATUSES),contact_name:optional,has_portal:bool,
  contact_email:{...optional,description:'Owner or admin session only.'},payout_note:{...optional,description:'Owner or admin session only.'}};
const commission=obj({id,affiliate_id:id,campaign_id:id,amount_cents:num,status:values(COMMISSION_STATUSES),
  contact_name:optional,campaign_name:text,created_at:instant});
const affiliates={
  campaigns:['listAffiliateCampaigns','List affiliate programs',rows(obj({id,name:text,status:values(CAMPAIGN_STATUSES),
    event:values(EVENTS),commission_kind:values(KINDS),cookie_days:num,summary:text,affiliates:num,leads:num,sales:num,earned_cents:num}),200)],
  affiliates:['listProjectAffiliates','List project affiliates',rows(obj({...member,clicks:num,leads:num,customers:num,...totals}),500)],
  affiliate:['getProjectAffiliate','Review one affiliate',obj({affiliate:obj({...member,contact_phone:optional}),
    enrollments:rows(obj({campaign_id:id,name:text,status:text})),links:rows(obj({id,campaign_id:id,code:text,destination_url:text,clicks:num})),
    referrals:rows(obj({id,campaign_id:id,source:text,created_at:instant}),200),commissions:rows(commission,300),
    payouts:rows(obj({id,amount_cents:num,note:{...optional,description:'Owner or admin session only.'}}),100),link_base:text})],
  commissions:['listAffiliateCommissions','List recent commission entries',rows(obj({...commission.properties,affiliate_name:text}),500)],
  dashboard:['getAffiliateDashboard','Read affiliate performance and balances',obj({days:num,affiliates:num,active_affiliates:num,
    clicks:num,leads:num,sales:num,...totals,earned_period_cents:num,top:rows(obj({id,name:optional,earned_cents:num,commissions:num}))})],
};

const status=values(EVENT_STATUSES);
const event={id,title:text,slug:text,time_zone:text,starts_at:instant,ends_at:optional,location:optional,
  starts_local:text,ends_local:text,starts_label:text,ends_label:text,state:values(['upcoming','live','ended']),
  status,capacity:cap,description:optional,speakers:optional,notices:optional,token_hint:optional};
const link={token:{...text,description:'Returned once. Keep the event link private until ready to share.'},public_url:text,embed:text};
function events(checkin) {
  return {
    list:['listProjectEvents','List up to 200 events by descending start time',rows(obj({...event,attendees:num}),200)],
    get:['getProjectEvent','Review one event and attendance',obj({...event,tickets:rows(obj({id,name:text,capacity:cap,price_cents:{const:0}}),MAX_TICKETS),
      signups:obj({count:num,attendees:num,...(checkin?{checked_in:num}:{})}),
      registrations:{...rows(obj({id,attendees:num,ticket_id:id,created_at:instant,contact_name:optional,
        contact_email:optional,...(checkin?{checked_in_at:optional}:{})}),300),description:'Owner or admin session only. Contact visibility restrictions apply.'}})],
    save:['saveProjectEvent','Create or replace a free event',obj({id,...link},['id'])],
    status:['setProjectEventStatus','Publish or unpublish an event',obj({status},['status'])],
    duplicate:['duplicateProjectEvent','Copy an event into a new draft',obj({id,slug:text,...link},['id','slug','token','public_url','embed'])],
    checkin:['checkInEventRegistration','Record or undo attendance',obj({id,registration_id:id,checked_in:bool},['id','registration_id','checked_in'])],
  };
}
const local={type:'string',pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$',description:'Local time in time_zone, for example 2026-12-05T18:30.'};
function eventBody(key,fields,required) {
  if(key!=='save') return obj(fields,required);
  // Unlike the MCP field table, the REST validator defaults an omitted zone to UTC.
  return obj({...fields,title:{...text,minLength:1,maxLength:160},slug:{...text,pattern:'^[A-Za-z0-9][A-Za-z0-9-]{2,79}$'},
    time_zone:{...text,default:'UTC'},starts_at:local,ends_at:{anyOf:[local,{enum:['',null]}],description:'Optional local time after the start.'},
    capacity:{anyOf:[cap,{type:'string',pattern:'^(?:|0*[1-9][0-9]*)$',maxLength:6}],description:'An empty value means unlimited attendance.'},
    status:{...status,default:'draft'},location:{...text,maxLength:255},description:{...text,maxLength:4000},
    speakers:{...text,maxLength:2000},notices:{...text,maxLength:2000},tickets:{oneOf:[text,rows(text,MAX_TICKETS)],
      description:'Up to ten free ticket types, one per line or array item. Use Name or Name | seats (1–999999). Omission creates a Free ticket. Saving replaces the ticket list.'}},
  ['title','starts_at']);
}

export function engagementPaths({ok,ERR,J}) {
  const paths={};
  function include(table,details,affiliate) {
    for(const [key,method,url,permission,,description,props,required] of table) {
      if(key==='checkin'&&!config.crm.eventCheckin) continue;
      const [operationId,summary,schema]=details[key];
      const write=method==='POST';
      const fields=Object.fromEntries(Object.entries(props).map(([name,field])=>[name,field.type==='integer'?{...field,minimum:1}:field]));
      if(key==='commissions') fields.status=values(COMMISSION_STATUSES);
      if(key==='dashboard') fields.days={...id,maximum:365,default:30,description:'Applies to leads and earned_period_cents. Clicks, sales and commission balances are cumulative.'};
      const parameters=Object.entries(fields).filter(([name])=>!write||name==='project')
        .map(([name,schema])=>({name,in:name==='id'?'path':'query',required:required.includes(name),schema}));
      const access=affiliate?'Requires read scope and '+permission+'. API keys omit contact email, phone and payout notes.':
        write?'Requires a signed-in owner or admin with write permission. API keys receive 403. Body fields override query values. No email is sent.':'Requires read scope.';
      const path=url.replace(':id','{id}');
      const entry=paths[path]??={};
      entry[method.toLowerCase()]={operationId,summary,tags:[affiliate?'affiliates':'events'],parameters,
        description:access+' '+description,
        ...(write?{security:[{browserSession:[]}],requestBody:{required:true,content:J(eventBody(key,fields,required))}}:{}),
        responses:{...ok(summary,schema),400:ERR,403:ERR,404:ERR,...(write?{409:ERR}:{})}};
    }
  }
  if(affiliateToolsEnabled()) include(AFFILIATE_SPEC,affiliates,true);
  if(eventToolsEnabled()) include(EVENT_SPEC,events(config.crm.eventCheckin),false);
  return paths;
}
