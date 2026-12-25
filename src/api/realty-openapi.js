// REST registers the full endpoint table. REALTY_SPARK_TOOLS affects only
// discovery by MCP clients. Keep the public document independent of accounts,
// credentials and provider responses.
import { REALTY_ENDPOINTS, REALTY_MCP_TOOLS, REALTY_TOOLS } from '../realty/tools.js';

const text={type:'string'}, bool={type:'boolean'}, count={type:'integer'}, numeric={type:'number'};
const optionalNumber={type:['number','null']}, optionalText={type:['string','null']};
const identifier={type:['string','integer']}, provider={type:'object',additionalProperties:true};
const list=items=>({type:'array',items});
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const range=(minimum,maximum,value)=>({type:'integer',minimum,maximum,default:value});
const project={type:'integer',minimum:1,description:'Workspace project whose saved connection to use. Defaults to the selected or first project.'};
const mls={type:'string',pattern:'^[A-Za-z0-9-]{3,20}$'};

function requestSchema(key,name) {
  // Never mutate the schemas used by the MCP client.
  const schema=structuredClone(REALTY_TOOLS[name].inputSchema);
  const p=schema.properties;
  p.project=project;
  if(p.limit)p.limit=range(1,25,key==='search'?10:25);
  if(p.page)p.page={type:'integer',minimum:1,default:1};
  if(p.query)p.query={type:'string',minLength:1};
  if(p.location)p.location={type:'string',minLength:1,description:'City, ZIP code or county.'};
  if(p.report_date)p.report_date={type:'string',pattern:'^[0-9]{1,2}/[0-9]{4}$',description:'Newest reporting month, MM/YYYY.'};
  if(p.mls_number)p.mls_number=key==='reverse_prospecting'?{type:'string',minLength:1}:mls;
  if(key==='search') {
    schema.anyOf=[{required:['query']},{required:['property_type_codes','status_values']}];
    p.property_type_codes.minItems=1;
    p.status_values.minItems=1;
  }
  if(key==='cma') {
    schema.anyOf=[{required:['mls_number']},{required:['address']}];
    p.address={type:'string',minLength:1};
    p.radius_miles={type:'number',minimum:0.1,maximum:25,default:1};
    p.months=range(1,36,6);
    p.max_comps=range(1,25,10);
  }
  if(key==='hot_sheet') {
    p.days=range(1,30,1);
    p.location.description+=' Only applied on the FlexMLS fallback. Spark does not receive this filter.';
  }
  if(key==='help')p.top_k=range(1,5,3);
  if(key==='share_link') {
    p.mls_numbers={...list(mls),minItems:1,maxItems:50};
    p.type.default='Direct';
  }
  if(key==='listing_to_crm') {
    p.contact.required=['name'];
    p.contact.properties.name={type:'string',pattern:'\\S'};
    p.confirm={type:'boolean',const:true,description:'Explicit confirmation of the CRM writes.'};
    schema.required=[...new Set([...schema.required,'confirm'])];
  }
  return schema;
}

const row={
  ListingId:{type:['string','integer','null']},ListingKey:{type:['string','integer','null']},
  UnparsedAddress:optionalText,ListPrice:optionalNumber,MlsStatus:optionalText,
  BedsTotal:optionalNumber,BathsTotal:optionalNumber,BuildingAreaTotal:optionalNumber,FlexmlsLink:optionalText,
};
const market=object({LocationField:text,LocationValue:{type:['string','number']},PropertyTypeCode:text});
const table={columns:list(text),rows:list(provider)};
const spark={results:list(provider),pagination:{type:['object','null']}};
const media=items=>({oneOf:[list(items),object({error:text})]});
const listings={total:count,rows:list(object(row)),source:text};
const responses={
  search:object({...listings,page:count,pages:{type:['integer','null']},
    filter_used:object({_filter:optionalText,property_type_codes:list(text),status_values:list(text)}),
    decomposition:{type:['object','null']}}),
  my_listings:object(listings),
  listing:object({listing:provider,photos:media(object({id:identifier,name:text,caption:text,url:optionalText,primary:bool,room:optionalText},
    ['caption','url','primary','room'])),open_houses:media(provider),source:text}),
  market_stats:object({market,stats:list(text),table:object(table),errors:list(provider),source:text}),
  market_report:object({market,tables:list(object({key:text,title:text,...table})),summary:list(text),errors:list(provider),source:text}),
  help:object({query:text,results:list(object({url:optionalText,title:optionalText,text,score:optionalNumber})),note:text}),
  share_link:object({link:{description:'Shared link response from FlexMLS.'},listing_keys:list(identifier),
    missing:list(object({mls_number:text,error:text}))}),
  hot_sheet:{oneOf:[
    object({via:{const:'spark'},days:count,...spark}),
    object({via:{const:'flexmls_mcp'},days:count,market:{anyOf:[market,{type:'null'}]},total:count,
      rows:list(object({...row,ModificationTimestamp:optionalText})),filter_used:text,note:text}),
  ]},
  reverse_prospecting:object({listing_id:text,searches_checked:count,truncated:bool,
    matches:list(object({saved_search_id:identifier,name:text,contact_ids:list(identifier)},['contact_ids']))}),
  cma:object({
    subject:provider,criteria:provider,close_fields:provider,comps_total:count,
    rows:list(object({ListingId:row.ListingId,address:optionalText,close_price:optionalNumber,close_date:optionalText,
      beds:optionalNumber,baths:optionalNumber,sqft:optionalNumber,price_per_sqft:optionalNumber,
      distance_miles:optionalNumber,FlexmlsLink:optionalText,missing:list(text)})),
    price_per_sqft:object({n:count,median:optionalNumber,q1:optionalNumber,q3:optionalNumber,iqr:optionalNumber,
      min:optionalNumber,max:optionalNumber}),
    implied_range:{anyOf:[object({low:numeric,mid:numeric,high:numeric,basis:text}),{type:'null'}]},
    adjustments:text,notes:list(text),source:text,
  }),
  listing_to_crm:object({contact_id:identifier,new:bool,tag:text,tags:list(text),note:text,
    listing:object({mls_number:text,address:optionalText,list_price:{type:['number','string','null']},status:optionalText,FlexmlsLink:optionalText})}),
  post_draft:object({draft:{const:true},published:{const:false},mls_number:text,caption:text,
    photos:{...list(text),maxItems:5},features_from_remarks:list(text),missing_fields:list(text),
    brand_check:{enum:['clean','blocked_word_found']},review:text}),
};

const index=object({
  toolkit:{const:'realty'},routes:list(object({key:text,method:text,path:text,permission:{enum:['read','write']},needs:text,mcp:text})),
  connections:{...object({flexmls:bool,spark:bool}),additionalProperties:false},note:text,
});
const notes={
  share_link:'This write creates a public link on FlexMLS. Review the listings and sharing permissions before calling.',
  listing_to_crm:'Requires confirm=true. The CRM upsert, tag and note are separate operations. Check for partial changes before retrying.',
  hot_sheet:'Spark is preferred. The location filter applies only to the FlexMLS fallback.',
  listing:'Photos or open houses may contain a provider error even when the listing was retrieved.',
  reverse_prospecting:'Checks at most four pages per search. A truncated result can omit matches.',
};

export function realtyPaths({ok,ERR,J}) {
  const tags=['realty'];
  const paths={'/api/v1/realty':{get:{
    operationId:'realtyIndex',tags,summary:'List real estate routes and saved connection availability',
    description:'Read scope. Connection flags indicate presence only. Some Spark MCP tools require REALTY_SPARK_TOOLS=1.',
    'x-permission':'read',parameters:[{name:'project',in:'query',schema:project}],
    responses:{...ok('Route catalog and connection status',index),403:ERR,404:ERR},
  }}};
  for(const [key,[method,path,permission,needs,name,description]] of Object.entries(REALTY_ENDPOINTS)) {
    const input=requestSchema(key,name);
    const schema=responses[key]??object(spark);
    const listed=REALTY_MCP_TOOLS.some(t=>t.name===name);
    const summary=key.replaceAll('_',' ');
    paths[path]={[method.toLowerCase()]:{
      operationId:name,tags,summary:'Real estate · '+summary+' ('+permission+' scope)',
      description:[description,notes[key],'Requires '+needs.replace('|',' or ')+' access.',
        !listed?'The Spark-only MCP tool is disabled. REST remains available with a Spark connection.':''].filter(Boolean).join(' '),
      'x-permission':permission,'x-requires-connection':needs,...(listed?{'x-mcp-tool':name}:{}),
      requestBody:{required:!!(input.required.length||input.anyOf),content:J(input)},
      responses:{...ok('Real estate '+summary,schema),400:ERR,403:ERR,404:ERR,
        409:{...ERR,description:'A required project connection is missing.'},
        502:{...ERR,description:'Provider or downstream service failed.'},
        504:{...ERR,description:'Provider request timed out.'}},
    }};
  }
  return paths;
}
