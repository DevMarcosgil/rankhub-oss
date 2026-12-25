// These routes are mounted outside api/v1.js. Override its default bearer
// security explicitly, particularly for the private browser notebooks.
const text={type:'string'};
const bool={type:'boolean'};
const count={type:'integer',minimum:0};
const positive={type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER};
const array=items=>({type:'array',items});
const object=(properties,required=[])=>({type:'object',properties,required});
const input=(properties,required=[])=>({...object(properties,required),additionalProperties:false});
const param=(name,location,schema,description,required=false)=>({name,in:location,schema,description,required});
const query=(name,schema,description)=>param(name,'query',schema,description);
const path=(name,schema,description)=>param(name,'path',schema,description,true);
const csrf=required=>param('X-CSRF-Token','header',{...text,minLength:1},
  'Browser writes require the current page token matching the session and rh_csrf cookie.',required);
const session={browserSession:[]};
const sessionWrite={...session,csrfCookie:[]};
const device={deviceBearer:[]};
const bearer={bearer:[]};

const noteId={...text,pattern:'^[0-9]{14}-[0-9a-f]{24}$'};
const uuid={...text,pattern:'^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'};
const revision={...text,minLength:1,description:'Opaque current version from this notebook and login.'};
const notePath=path('id',noteId,'ID in the selected notebook.');
const source=query('source',{...text,enum:['rankhub','polymath']},
  'Pin the destination. Omission selects Polymath when configured, otherwise RankHub. Choosing Polymath sends data to the configured service.');
const remote=query('source',{...text,const:'polymath'},'Select polymath explicitly. This operation requires a configured Polymath connection.');
const jobParams=[
  path('jobId',positive,'Accessible job in the selected project.'),
  param('project','query',positive,'Project owning this job.',true),
];
const guards=[
  param('X-Notes-Workspace','header',positive,'Optional check against the signed-in workspace. A mismatch returns 403.'),
  param('X-Notes-User','header',positive,'Optional check against the signed-in user. A mismatch returns 403.'),
];
const filters=[
  query('q',{...text,maxLength:256},'Search visible text and labels. RankHub matches all terms.'),
  query('archived',{...bool,default:false},'Select the archive instead of active notes.'),
  query('limit',{type:'integer',minimum:1,maximum:200,default:40},'RankHub allows 1–100. Polymath supports up to 200 for restricted numeric searches.'),
  query('offset',{...count,maximum:Number.MAX_SAFE_INTEGER,default:0},'Skip this many matches. RankHub allows up to 10,000,000.'),
  query('status',text,'Polymath status filter only.'),
  query('order',text,'Polymath ordering only.'),
  query('created_before',text,'Polymath creation cutoff only.'),
];
const nativeFields={
  title:{...text,maxLength:512,pattern:'^[^\\u0000]*$'},
  body:{...text,maxLength:250000,pattern:'^[^\\u0000]*$'},
  tags:{type:'array',maxItems:64,items:{...text,minLength:1,maxLength:96,pattern:'^(?=.*\\S)[^,\\r\\n\\u0000]+$'},
    description:'RankHub trims and deduplicates labels.'},
  archived:bool,pinned:bool,
};
const remoteFields={title:text,body:text,tags:array(text),links:array({}),archived:bool,pinned:bool,status:text};
const createNote={
  description:'Use the schema for the selected source. A RankHub request_id deduplicates retries by creator and notebook. Reusing it for different content returns 409.',
  anyOf:[
    {title:'RankHub',...input({...nativeFields,request_id:uuid},['request_id']),
      anyOf:['title','body'].map(key=>({required:[key],properties:{[key]:{pattern:'\\S'}}}))},
    {title:'Polymath',...input({...remoteFields,request_id:text}),description:'Only for source=polymath. Content validation is performed by that service.'},
  ],
};
const editNote={
  description:'Supply the current revision. Reload on conflict. Native notes require a title or body after editing. Restoring a native version is a separate operation from changing fields.',
  anyOf:[
    {title:'RankHub edit',...input({...nativeFields,revision:uuid},['revision'])},
    {title:'RankHub restore',...input({revision:uuid,restore:{...uuid,description:'Prior revision from versions.'}},['revision','restore'])},
    {title:'Polymath edit',...input({...remoteFields,revision},['revision'])},
  ],
};
const note=object({
  ...remoteFields,id:noteId,created:text,updated:text,revision,
  attachments:array(object({name:text,label:text})),
  locked_fields:array({...text,enum:['title','body','tags']}),
});
const withVersions=object({...note.properties,can_restore:bool,versions:{
  ...array(object({...note.properties,truncated:bool})),maxItems:20,
  description:'RankHub history, newest first. Body previews are limited to 512 characters.',
}});
const list=object({notes:array(note),total:count},['notes','total']);
const login='Direct browser sign-in to an internal workspace only. API keys, OAuth, device tokens, support and impersonation sessions cannot open Notes. Responses are private and must not be cached.';
const personal='The session selects the personal notebook. Clients cannot override the user, workspace, folder or vault.';
const shared='Requires Field, jobs.view and access to this project and job. The notebook is shared on the job. Without money.view, amounts are masked, locked fields cannot be changed and native versions cannot be restored.';
function notebook(job,write,parameters=[]){
  return {
    tags:job?['field','notes']:['notes'],
    security:[write?sessionWrite:session],
    description:[login,job?shared:personal,write?'Requires workspace write permission and a same-origin CSRF check.':'',
      job&&write?'Requires jobs.edit and an unarchived job.':''].filter(Boolean).join(' '),
    parameters:[...(job?jobParams:[]),...parameters,...guards,...(write?[csrf(true)]:[])],
  };
}

export function notesDevicesPaths({ok,ERR,J}){
  const paths={};
  const json=schema=>({required:true,content:J(schema)});
  const errors={400:ERR,403:ERR,404:ERR,422:ERR,502:ERR,
    503:{...ERR,description:'The selected Polymath connection or vault is unavailable.'},
    504:{...ERR,description:'Polymath timed out. Verify the destination before retrying a write.'}};
  const writeErrors={...errors,409:{...ERR,description:'A revision or create key conflicts with the saved note.'},413:ERR,415:ERR};
  for(const job of [false,true]){
    const root=job?'/api/v1/field/jobs/{jobId}/notes':'/api/v1/notes';
    const kind=job?'FieldJob':'Personal';
    const label=job?'shared job':'personal';
    paths[root]={
      get:{operationId:'list'+kind+'Notes',summary:'List '+label+' notes',...notebook(job,false,[source,...filters]),
        responses:{...ok('Visible notes and matching total',list),...errors}},
      post:{operationId:'create'+kind+'Note',summary:'Create a '+label+' note',...notebook(job,true,[source]),
        requestBody:json(createNote),responses:{...ok('Existing create request or provider response',note),
          201:{description:'Note created',content:J(note)},...writeErrors}},
    };
    paths[root+'/{id}']={
      get:{operationId:'read'+kind+'Note',summary:'Read a '+label+' note',
        ...notebook(job,false,[notePath,source,query('history',{...text,const:'1'},'Request up to 20 earlier RankHub versions.')]),
        responses:{...ok('Note and optional history',withVersions),...errors}},
      patch:{operationId:'edit'+kind+'Note',summary:'Edit a '+label+' note or restore a RankHub version',
        ...notebook(job,true,[notePath,source]),requestBody:json(editNote),
        responses:{...ok('Saved note with its new revision',note),...writeErrors}},
    };
  }
  paths['/api/v1/notes/{id}/copy-to-polymath']={post:{
    operationId:'copyPersonalNoteToPolymath',summary:'Copy one reviewed personal RankHub revision to Polymath',
    ...notebook(false,true,[notePath]),
    requestBody:json(input({consent:{...text,const:'copy-current-version'},revision:uuid},['consent','revision'])),
    responses:{...ok('Polymath note ID. Only title, body and tags are copied. The reviewed revision is the remote create key.',
      object({id:noteId},['id'])),...writeErrors},
  }};
  const name={...text,pattern:'^[0-9a-f]{64}\\.(avif|bmp|gif|jpeg|jpg|png|svg|webp|flac|m4a|mp3|ogg|wav|webm|3gp|mkv|mov|mp4|ogv|pdf)$'};
  paths['/api/v1/notes/{id}/attachments/{name}']={get:{
    operationId:'downloadPersonalNoteAttachment',summary:'Download a personal Polymath attachment',
    ...notebook(false,false,[notePath,path('name',name,'Attachment name returned by Polymath.'),remote,
      query('workspace',positive,'Guard the current workspace against account changes.'),
      query('user',positive,'Guard the current user against account changes.')]),
    responses:{...errors,401:ERR,413:ERR,429:ERR,200:{description:'Private download up to 25 MiB.',
      headers:{'Content-Disposition':{schema:text}},content:{'application/octet-stream':{schema:{...text,format:'binary'}}}}},
  }};
  paths['/api/v1/notes/import-keep']={post:{
    operationId:'importPersonalKeepArchive',summary:'Send a Google Keep Takeout ZIP to the personal Polymath notebook',
    ...notebook(false,true,[remote]),
    requestBody:{required:true,description:'Stream the raw archive, up to 128 MiB (134217728 bytes). The same limit applies to chunked uploads.',
      content:{'application/zip':{schema:{...text,format:'binary'}}}},
    responses:{...ok('Import totals from Polymath',object({imported:count,duplicates:count,skipped:count,attachments:count,
      details:{type:'object',additionalProperties:count}})),...writeErrors,409:{...ERR,description:'Choose the Polymath notebook or resolve an import conflict.'}},
  }};

  const token={...text,pattern:'^[0-9a-fA-F]{64,200}$',writeOnly:true,description:'Sensitive APNs registration token. Separate from the device bearer credential.'};
  const push={tags:['devices'],security:[device,bearer,sessionWrite],parameters:[csrf(false)],
    description:'Requires read permission. Accepts an iPhone device bearer, a bearer with read scope, or a browser session with CSRF protection. Acts on the signed-in user and workspace.'};
  paths['/api/v1/devices/push']={post:{
    operationId:'registerAppPush',summary:'Register or update this iPhone for push notifications',...push,
    requestBody:json(object({token,environment:{...text,enum:['production','sandbox'],default:'production'},
      app_version:{...text,maxLength:20,description:'Stored up to 20 characters.'}},['token'])),
    responses:{...ok('Registration ID. Registering the same token again associates it with the current user and workspace.',
      object({id:positive,registered:{const:true}},['id','registered'])),400:ERR,403:ERR,
      409:{...ERR,description:'Twenty other phones are registered for this user in the workspace.'}},
  }};
  paths['/api/v1/devices/push/remove']={post:{
    operationId:'removeAppPush',summary:'Unregister an iPhone push token',...push,
    requestBody:json(object({token},['token'])),
    responses:{...ok('Number removed. Zero if already absent or associated with another account.',
      object({removed:{...count,maximum:1}},['removed'])),403:ERR},
  }};
  paths['/api/v1/devices/session']={post:{
    operationId:'createDeviceHandoff',summary:'Create a single-use in-app browser handoff',tags:['devices'],security:[device],
    description:'Requires read permission and a valid rhd_ device bearer. Open the returned URL inside the native app within 120 seconds. It is a single-use credential. Keep it out of logs and shared messages.',
    requestBody:{content:J(object({next:{...text,pattern:'^/(?!/)',description:'Local app path. Unsafe or missing destinations fall back to the Field home.'}}))},
    responses:{...ok('Relative handoff URL',object({url:{...text,pattern:'^/devices/open/'}},['url'])),403:ERR},
  }};
  const nullable={type:['string','null']};
  const color={...nullable,pattern:'^#[a-fA-F0-9]{6}$'};
  const brand=object({name:{...nullable,maxLength:60},logo_url:{...nullable,maxLength:500,pattern:'^https://'},
    primary_color:color,accent_color:color,support_email:{...nullable,maxLength:191,format:'email'}},
    ['name','logo_url','primary_color','accent_color','support_email']);
  paths['/api/v1/brand']={get:{
    operationId:'readWorkspaceBrand',summary:'Read the current workspace’s white-label brand',tags:['agency'],security:[bearer,session],
    description:'Requires read permission. Uses the parent agency brand for a sub-account. A device bearer cannot access this route.',
    responses:{...ok('Brand settings or null when no visual brand is configured.',
      object({brand:{anyOf:[brand,{type:'null'}]}},['brand'])),403:ERR},
  }};
  return paths;
}
