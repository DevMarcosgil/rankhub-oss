// These routes stay mounted when their feature is off, but return 404.
// Evaluate the same flags on every documentation request.
import { config } from '../config.js';
import { CALENDAR_SPEC,calendarToolsEnabled } from './calendar-spec.js';
import { OBJECTIVES,SPECIAL_CATEGORIES,CTAS,BID_STRATEGIES,MAX_ADSETS,MAX_ADS_PER_SET,MIN_DAILY_CENTS } from '../ads/meta.js';
import { MATCH_TYPES,MAX_AD_GROUPS,MAX_ADS_PER_GROUP } from '../ads/google.js';
import { CHANNEL_IDS } from '../crm/phone/call-tracking.js';
import { AFTER_ACTIONS } from '../crm/phone/call-hours.js';

const text={type:'string'},bool={type:'boolean'},id={type:'integer',minimum:1};
const nullableId={type:['integer','null'],minimum:1},nullableText={type:['string','null']};
const num={type:'integer',minimum:0},date={type:'string',format:'date'},timestamp={type:'string',format:'date-time'};
const yes={type:'boolean',const:true};
const str=maxLength=>({type:'string',maxLength});
const choice=(...values)=>({type:'string',enum:values});
const list=(items,options={})=>({type:'array',items,...options});
const obj=(properties={},required=[])=>({type:'object',properties,...(required.length?{required}:{})});
const query=(name,schema,required=false)=>({name,in:'query',schema,required});
const project=query('project',id,true);
const pathId={name:'id',in:'path',required:true,schema:id};
const input=(properties,required=[])=>obj({project:id,...properties},['project',...required]);
const time={type:'string',pattern:'^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'};
const range={...choice('7d','30d','90d'),default:'30d'};
const country={type:'string',pattern:'^[A-Za-z]{2}$'};
const after=choice(...AFTER_ACTIONS);
const enabled={type:'integer',enum:[0,1]};
const channels=choice('facebook','fb_group','instagram','pinterest','tiktok','gbp','linkedin','x','youtube','threads','bluesky');
const post=obj({id,channel:text,status:text,approval_status:nullableText,body:text,media_url:nullableText,
  scheduled_at:nullableText,planned_at:nullableText,category:nullableText,queue_id:nullableId,created_at:timestamp});
const https={...str(1000),pattern:'^https://[^ ]+$'};
const geo=obj({lat:{type:'number',minimum:-90,maximum:90},lng:{type:'number',minimum:-180,maximum:180},
  radius_miles:{type:'number',minimum:1,maximum:50,default:15}},['lat','lng']);
const name={...str(120),minLength:1};
const budget={type:'integer',minimum:MIN_DAILY_CENTS};
const bids={bid_strategy:choice(...BID_STRATEGIES),bid_amount_cents:id};
const creative=obj({name,message:str(2000),headline:str(100),image_url:https,link:https,cta:choice(...CTAS),
  creative_type:choice('link','carousel','video'),video_id:str(60),video_url:https,
  cards:list(obj({image_url:https,headline:str(100),link:https,description:str(200)}),{minItems:2,maxItems:10})});
const adset=obj({name,daily_budget_cents:budget,...bids,targeting:obj({countries:list(country),geo,
  age_min:{type:'integer',minimum:18,maximum:65},age_max:{type:'integer',minimum:18,maximum:65}}),
  ads:list(creative,{maxItems:MAX_ADS_PER_SET})});
const googleAd=obj({headlines:list(str(30),{minItems:3,maxItems:15}),
  descriptions:list(str(90),{minItems:2,maxItems:4}),final_url:https});
const group=obj({name,cpc_bid_cents:{...id,default:100},keywords:list({oneOf:[str(80),obj({text:str(80),
  match:{...choice(...MATCH_TYPES),default:'PHRASE'}},['text'])]}),ads:list(googleAd,{maxItems:MAX_ADS_PER_GROUP})});
const spec=obj({name,objective:choice(...OBJECTIVES),special_ad_categories:list(choice(...SPECIAL_CATEGORIES)),
  budget_mode:choice('campaign','adset'),daily_budget_cents:budget,lifetime_budget_cents:budget,end_time:timestamp,
  ...bids,adsets:list(adset,{maxItems:MAX_ADSETS}),ad_groups:list(group,{maxItems:MAX_AD_GROUPS})},['name']);
const platform={...choice('meta','google'),default:'meta'};
const campaign={id,platform,name:text,objective:nullableText,daily_budget_cents:num,status:text,error:nullableText};

function calendars(add) {
  const windows=list(obj({day:{type:'integer',minimum:0,maximum:6},start:{type:'integer',minimum:0,maximum:1435,multipleOf:5},
    end:{type:'integer',minimum:5,maximum:1440,multipleOf:5}},['day','start','end']),{maxItems:28,
    description:'Non-overlapping local windows in minutes from midnight. Sunday is day 0. End must exceed start.'});
  const totals={calendars:num,members:num};
  const definitions={
    calendars:['listProjectCalendars','List visible calendars',obj({project:id,calendars:list(obj({id,name:text,type:text,
      timezone:text,active:bool,duration_minutes:id,schedule_id:nullableId,access:obj({view:bool,manage:bool,assignedOnly:bool})}))})],
    schedules:['listAvailabilitySchedules','List shared schedules',obj({project:id,schedules:list(obj({id,name:text,user_id:nullableId,
      user_email:nullableText,availability:windows,calendars:list(obj({id,name:text})),members:list(obj({calendar_id:id,user_id:id}))}))})],
    slots:['listCalendarSlots','Preview open times without booking',obj({project:id,calendar_id:id,timezone:text,active:bool,
      days:list(obj({date,full:bool,needs_service:bool,times:list(obj({start_at:text,end_at:text,label:text,seats_left:num}))}))})],
    save_schedule:['saveAvailabilitySchedule','Create or edit a shared schedule',obj({id,...totals})],
    attach:['setCalendarSchedule','Attach or detach a shared schedule',{oneOf:[obj({schedule_id:id,...totals},['schedule_id']),obj({detached:yes},['detached'])]}],
  };
  for(const [key,method,url,admin,,description,fields] of CALENDAR_SPEC) {
    const [operationId,summary,result]=definitions[key];
    const options={admin,description};
    if(key==='slots') options.params=[query('date',{...fields.date,format:'date'}),query('days',{...id,maximum:14,default:7}),
      query('service_id',id),query('duration',{...fields.duration,minimum:1})];
    if(key==='save_schedule') options.body={...input({schedule_id:id,name:{...str(80),minLength:1},availability:windows,user_id:nullableId}),
      anyOf:[{required:['schedule_id']},{required:['name','availability']}]};
    if(key==='attach') options.body=input({schedule_id:{...nullableId,description:'Send null to detach. Omitting this field also detaches the schedule.'}});
    add(url.replace(':id','{id}'),method.toLowerCase(),operationId,summary,result,options);
  }
}

export function communicationsPaths({ok,ERR,J}) {
  const crm=config.crm||{};
  const paths={};
  function add(path,method,operationId,summary,result,{admin=false,description='',body,params=[],optionalProject=false}={}) {
    const read=method==='get';
    const access=admin?'Owner or admin session required. API keys receive 403.':read?'Requires read scope.':'Requires write scope.';
    const parameters=[...(path.includes('{id}')?[pathId]:[]),...(read?[project]:optionalProject?[query('project',id)]:[]),...params];
    const operations=paths[path]??={};
    operations[method]={operationId,summary,tags:[path.split('/')[3]],parameters,
      description:[access,description,optionalProject?'Supply project in the body or query. The body takes precedence.':''].filter(Boolean).join(' '),
      ...(admin?{security:[{browserSession:[]}]}:{}),
      ...(body?{requestBody:{required:!optionalProject||!!body.required?.length||!!body.anyOf,content:J(body)}}:{}),
      responses:{...ok(summary,result),400:ERR,403:ERR,404:ERR,...(read?{}:{409:ERR})}};
  }
  if(crm.callTracking) {
    const range=choice('7d','30d','90d','1y');
    const metrics={calls:num,answered:num,missed:num,unique_callers:num,contacts:num,unlinked:num,jobs:num,
      invoiced_cents:num,paid_cents:num,cost_cents:num,cost_calls:num,cost_per_won_job_cents:{type:['integer','null']}};
    add('/api/v1/phone/lead-sources','get','getPhoneLeadSources','Review inbound calls and linked customer activity',obj({
      project:id,channel_options:list(obj({id:choice(...CHANNEL_IDS),label:text})),range,channels:list(obj({channel:text,label:text,...metrics})),
      totals:obj(metrics),unlinked_calls:num,unlinked:list(obj({session_id:id,peer:nullableText,channel:text,status:text}),{maxItems:25}),
    }),{params:[query('range',{...range,default:'30d'})],
      description:'The range filters inbound calls. Jobs and invoices are associated by contact. A customer can appear under multiple channels. These figures do not establish attribution.'});
    add('/api/v1/phone/number-channel','post','setPhoneNumberChannel','Set or clear the channel for a tracking number',obj({id,channel:text}),{
      admin:true,body:input({number_id:id,channel:choice(...CHANNEL_IDS,'')},['number_id']),
      description:'Omitting channel or sending an empty string clears the channel.'});
    add('/api/v1/phone/call-job','post','linkPhoneCallJob','Link or unlink a call and a job',obj({session_id:id,job_id:nullableId}),{
      admin:true,body:input({session_id:id,job_id:nullableId},['session_id']),
      description:'Linking to a job in this project fills a missing call contact from the job. Omitting job_id or sending null clears only the job link.'});
  }
  if(crm.adsApi) {
    const url='/api/v1/ads/campaigns';
    add(url,'get','listAdCampaigns','List up to 100 project campaigns',obj({project:id,campaigns:list(obj({...campaign,created_at:timestamp}))}));
    add(url+'/{id}','get','getAdCampaign','Read a campaign and its stored specification',
      obj({project:id,campaign:obj({...campaign,spec:obj(),external_ids:{type:['object','null']}})}));
    add(url,'post','saveAdCampaignDraft','Save a new or existing campaign draft',obj({project:id,id,errors:list(text)}),{
      body:input({id,platform,spec},['spec']),
      description:'Only a name is required inside spec to save locally. Inspect errors before submission. Google uses daily_budget_cents and ad_groups with keywords and ads. Meta uses objective and adsets. Lifetime budgets require an end date. Housing ads require the HOUSING category, full age range, no gender targeting and at least a 15-mile radius for a place.'});
    add(url+'/{id}/submit','post','submitAdCampaign','Submit a campaign in paused state',obj({project:id,id,submitted:yes,ids:obj()}),{
      admin:true,body:input({confirm:yes,verified:{...bool,description:'Use true only after verifying the numerical claims.'}},['confirm']),
      description:'Requires explicit confirmation, platform credentials and a successful publication check. Creates paused objects at the provider. No budget is activated.'});
  }
  if(crm.socialPlannerApi) {
    const url='/api/v1/social/posts';
    const item=url+'/{id}';
    const compose={project:id,text:str(5000),media_url:str(1000),title:str(120),link:str(1000),story:bool,
      channels:{oneOf:[list(channels,{minItems:1}),{...text,description:'Channel keys separated by commas, spaces, pipes or semicolons.'}]},
      scheduled_at:nullableText,require_approval:bool,queue_id:id,category:str(80),first_comment:str(2200)};
    const updates={body:str(10000),mediaUrl:{...nullableText,maxLength:1000},category:{...nullableText,maxLength:80},
      firstComment:{...nullableText,maxLength:2200},scheduledAt:nullableText};
    add(url,'get','listSocialPosts','List planner posts, newest first',obj({project:id,posts:list(post)}),
      {params:[query('status',str(20)),query('channel',str(30)),query('limit',{...id,maximum:500,default:100})]});
    add(item,'get','getSocialPost','Read one planner post',obj({post}));
    add(url,'post','composeSocialPosts','Compose social drafts, queue entries or scheduled posts',
      obj({groupId:text,results:list(obj({channel:text,id,ok:bool,status:text,reason:text,errors:list(text)}))}),
      {optionalProject:true,body:obj(compose,['channels']),
        description:'Review each channel result even after HTTP 200. A scheduled time can lead to later publication. Use require_approval for human review. Date-only input means 09:00 UTC. This request does not publish immediately.'});
    add(item,'patch','editSocialPost','Edit a draft or queued post',obj({post}),{optionalProject:true,
      body:{...obj({project:id,...updates}),anyOf:Object.keys(updates).map(k=>({required:[k]}))},
      description:'The edit endpoint uses camelCase fields. scheduledAt changes the planned time and null clears it.'});
    add(item+'/queue','post','queueSocialPost','Move a draft to a compatible queue',obj({id,queue_id:id,status:{const:'queued'}}),
      {optionalProject:true,body:obj({project:id,queue_id:id},['queue_id'])});
    add(item+'/approve','post','approveSocialPost','Approve a pending post',obj({id,status:choice('scheduled','draft')}),
      {admin:true,optionalProject:true,body:obj({project:id,allow_over_cap:{...bool,default:false}}),
        description:'A planned time schedules publication. Set allow_over_cap only to explicitly override the posting cadence limit.'});
    add(item+'/reject','post','rejectSocialPost','Return a pending post to draft',obj({id}),
      {admin:true,optionalProject:true,body:obj({project:id,reason:str(300)})});
  }
  const phone='/api/v1/phone/';
  if(crm.smsAnalytics||crm.smsRestrictionLog||crm.smsQuality||crm.smsRamp) {
    const metrics={project:id,range};
    if(crm.smsAnalytics) metrics.analytics=obj({range:obj(),totals:obj(),byDay:list(obj()),reasons:list(obj()),bySource:list(obj())});
    if(crm.smsAnalytics&&crm.smsAnalyticsV2) metrics.analytics_v2=obj({byCode:list(obj()),byNumber:list(obj())});
    if(crm.smsRestrictionLog) metrics.restrictions=list(obj({at:timestamp,kind:text,reason:text,channel:text,contact_id:nullableId,ref:nullableId}));
    if(crm.smsQuality) metrics.quality=obj({level:text,reasons:list(text),attempted:num,failed_rate:{type:['number','null']},opt_out_rate:{type:['number','null']},settings:obj()});
    if(crm.smsRamp) metrics.daily_limit=obj();
    add(phone+'messaging','get','getMessagingReport','Read enabled messaging indicators',obj(metrics),{
      params:[query('range',range)],description:'Reports only. STOP replies and restrictions remain in force. Reading a report grants no consent to contact anyone.'});
  }
  if(crm.callHours) {
    const url=phone+'call-hours';
    add(url,'get','listCallHours','List saved inbound call hours',obj({project:id,hours:list(obj({number_id:id,enabled,tz:text,
      open_time:time,close_time:time,days:text,holidays:text,after_action:after,after_message:text}))}));
    const body=input({number_id:id,enabled:{...bool,default:false},tz:{...text,description:'IANA time zone'},open:time,close:time,
      days:{oneOf:[list({...id,maximum:7}),{...text,description:'Comma-separated weekdays, Monday 1 through Sunday 7.'}]},
      holidays:{oneOf:[list(date,{maxItems:60}),text]},after_action:{...after,default:'voicemail'},after_message:str(300)},
    ['number_id','tz','open','close']);
    add(url,'post','saveCallHours','Save inbound routing hours for one number',obj({saved:yes,number_id:id,enabled}),{
      admin:true,body:{...body,if:{required:['enabled'],properties:{enabled:yes}},then:{required:['days'],properties:{days:{minItems:1,minLength:1}},
        if:{required:['after_action'],properties:{after_action:{const:'message'}}},then:{required:['after_message'],properties:{after_message:{minLength:1}}}}},
      description:'When enabled, select open days and provide a message for the message action. Equal times mean all day. Holidays override opening hours.'});
  }
  if(crm.phoneCountryGuard) {
    const url=phone+'countries';
    add(url,'get','listCallCountries','Read allowed destinations and supported country codes',
      obj({project:id,enabled:yes,countries:list(country),options:list(obj({iso2:country,name:text}))}));
    add(url,'post','saveCallCountries','Replace allowed calling countries',obj({saved:yes,countries:list(country)}),{
      admin:true,body:{...input({countries:{oneOf:[list(country),text]},confirm:bool}),anyOf:[
        {required:['countries'],properties:{countries:{minItems:1,minLength:1}}},{required:['confirm'],properties:{confirm:yes}}]},
      description:'Use codes from options. Empty or omitted countries with confirm true removes the restriction and allows all destinations. This does not establish consent to call.'});
  }
  if(crm.callReportV2) add(phone+'report','get','getCallReport','Read call activity and source attribution',
    obj({range:text,calls:list(obj()),sources:list(obj()),total:num,missed:num,voicemails:num,v2:obj(),...(crm.callVisitKeyword?{visit:obj()}:{})}),
    {params:[query('range',{...choice('7d','30d','90d','1y'),default:'30d'})],
      description:'The list and counts cover up to 500 recent calls. The v2 summary uses the full range. Recording and voicemail visibility follows caller permissions.'});
  if(crm.phonePoolLog) add(phone+'pool-changes','get','listPhonePoolChanges','Read the latest 25 number pool changes',
    obj({project:id,changes:list(obj({id,actor_id:nullableId,entity_id:nullableId,detail:text,created_at:timestamp}))}));
  if(calendarToolsEnabled()) calendars(add);
  return paths;
}
