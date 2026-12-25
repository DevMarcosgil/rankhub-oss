// Keep discovery under the same four independent switches as parity-w104.js.
import { w104On } from './parity-w104.js';
import { KINDS } from '../crm/countdown-rules.js';
import { DEFAULTS } from '../crm/comm-rules.js';
import { DELIVERY_STATUSES } from '../crm/webhooks.js';

const text={type:'string'}, bool={type:'boolean'}, id={type:'integer',minimum:1};
const count={type:'integer',minimum:0}, timestamp={type:'string',format:'date-time'};
const maybeText={type:['string','null']}, maybeInt={type:['integer','null']};
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const list=items=>({type:'array',items});
const str=maxLength=>({...text,maxLength});
const query=(name,schema,description)=>({name,in:'query',schema,description});
const pathId={name:'id',in:'path',required:true,schema:id};
const project=query('project',id,'Workspace project. The query takes precedence over the request body. Defaults to the first project by ID.');
const pagination=maximum=>[
  query('limit',{...id,maximum,default:25},'Whole number, clamped to the supported range.'),
  query('offset',{...count,maximum:100000,default:0},'Number of rows to skip, capped at 100000.'),
];
const page=items=>object({items:list(items),total:count,limit:id,offset:count});

const token={...text,pattern:'^[a-f0-9]{32}$'};
const color={...text,pattern:'^#?[a-fA-F0-9]{6}$'};
const appearance={
  width:{type:'integer',minimum:200,maximum:600,default:480},
  bg_color:{...color,default:'#1f2937'},text_color:{...color,default:'#ffffff'},label_color:{...color,default:'#9ca3af'},
  show_days:{...bool,default:true},expired_text:{...str(24),default:'Offer ended'},
};
const timerFields={
  name:{...str(80),minLength:1},kind:{...text,enum:KINDS},tz:{...text,default:DEFAULTS.quiet_tz,description:'IANA time zone for local dates and recurring timers.'},
  ...appearance,
};
const timerInput={
  ...object({project:id,...timerFields,
    ends_at:{...text,pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}',description:'ISO date and time. Without an explicit offset, use local time in tz.'},
    duration_min:{...id,maximum:129600,description:'Minutes from the first view, up to 90 days.'},
    recur_unit:{...text,enum:['day','week'],default:'day'},
    recur_time:{...text,pattern:'^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'},
    recur_dow:{...count,maximum:6,description:'Weekday from Sunday (0) to Saturday (6).'},
  },['name','kind']),
  oneOf:[
    {properties:{kind:{const:'fixed'}},required:['ends_at']},
    {properties:{kind:{const:'duration'}},required:['duration_min']},
    {properties:{kind:{const:'recurring'}},required:['recur_time'],
      if:{properties:{recur_unit:{const:'week'}},required:['recur_unit']},then:{required:['recur_dow']}},
  ],
};
const timer=object({id,...timerFields,kind_label:text,token,ends_at:{...maybeText,format:'date-time'},duration_min:maybeInt,
  recur_unit:text,recur_time:text,recur_dow:maybeInt,archived:bool,created_at:timestamp});
const campaign=object({id,name:text,channel:text,subject:maybeText,status:text,list_id:maybeInt,snapshot_at:{...maybeText,format:'date-time'},created_at:timestamp});
const template=object({id,name:text,category:text,subject:text,revision:count,created_at:timestamp,updated_at:timestamp});
const status={...text,enum:DELIVERY_STATUSES};
const delivery=object({id,endpoint_id:id,endpoint:maybeText,delivery_key:text,run_id:maybeInt,event:text,attempt:count,status,
  status_code:maybeInt,ms:maybeInt,error_class:maybeText,created_at:timestamp});

export function w104Paths({ok,ERR,J}) {
  const paths={};
  function add(path,method,operationId,summary,result,{params=[],body,description='',created=false}={}) {
    const read=method==='get';
    const responses={...ok(summary,result),400:ERR,403:ERR,404:ERR};
    if(created) {
      responses[201]=responses[200];
      delete responses[200];
    }
    const operations=paths['/api/v1/'+path]??={};
    operations[method]={
      operationId,summary,tags:[path.split('/')[0]],
      description:[read?'Requires read scope.':'Requires write scope.',description].filter(Boolean).join(' '),
      parameters:[...(path.includes('{id}')?[pathId]:[]),project,...params],
      ...(body?{requestBody:{required:body.required.length>0,content:J(body)}}:{}),
      responses,
    };
  }

  if(w104On('countdown')) {
    const url='countdown-timers';
    const preview=object({...timer.properties,remaining_ms:{type:'integer'},snippets:object({image:text,script:text})});
    add(url,'get','listCountdownTimers','List up to 200 timers with embed snippets, newest first',object({timers:list(preview)}),{
      params:[query('archived',{...bool,default:false},'True selects only archived timers. False selects active timers.')],
    });
    add(url,'post','createCountdownTimer','Create a countdown timer',object({timer,token}),{body:timerInput,created:true});
    add(url+'/{id}','get','getCountdownTimer','Read a countdown timer',object({timer}));
    add(url+'/{id}','put','replaceCountdownTimer','Replace countdown settings and keep the embed token',object({timer}),{
      body:timerInput,description:'Omitted display settings revert to defaults.',
    });
    add(url+'/{id}/archive','post','archiveCountdownTimer','Archive or restore a countdown timer',object({archived:bool}),{
      body:object({project:id,archived:{...bool,default:true}},[]),description:'Omit the body to archive. Set archived to false to restore.',
    });
  }
  if(w104On('emailRead')) {
    add('email/campaigns','get','listEmailCampaigns','List email campaigns, newest first',page(campaign),{params:pagination(200)});
    add('email/campaigns/{id}','get','getEmailCampaign','Read campaign metadata',object({campaign}));
    const stats=object({messages:count,sent:count,opened:count,clicks:count,clickers:count,tracked:count});
    add('email/campaigns/{id}/stats','get','getEmailCampaignStats','Read campaign message and engagement counts',object({stats}),{
      description:'Opened and clickers count messages with at least one open or click. Clicks counts all recorded clicks.',
    });
    add('email/templates','get','listEmailTemplates','List email template summaries by name',page(template),{
      params:[...pagination(200),query('category',str(40),'Exact category.'),query('search',str(60),'Literal substring of the name or subject.')],
    });
    add('email/templates/{id}','get','getEmailTemplate','Read an email template with its content blocks',
      object({template:object({...template.properties,blocks:list({type:'object'})})}));
  }
  if(w104On('inboundRecord')) {
    add('conversations/inbound-messages','post','recordInboundMessage','Record a reply received outside RankHub',
      object({conversation_id:id,message_id:id,status:{...text,const:'received'},sent:{...bool,const:false}}),{
        body:object({project:id,contact_id:id,channel:{...text,enum:['sms','email']},from:str(254),
          body:{...str(5000),minLength:1,pattern:'\\S'}},['contact_id','channel','body']),
        description:'Adds a received message to the contact thread. Sends nothing and skips automations, AI replies and campaign reply counts.',
      });
  }
  if(w104On('webhookLog')) {
    add('webhooks/deliveries','get','listWebhookDeliveries','Search webhook delivery attempts, newest first',page(delivery),{
      params:[...pagination(100),query('endpoint_id',id,'Filter by endpoint.'),query('status',status,'Delivery result.'),
        query('event',str(48),'Exact event name.'),query('q',str(80),'Literal substring of the event name.')],
      description:'Returns the error class without the underlying error text. No deliveries are retried.',
    });
  }
  return paths;
}
