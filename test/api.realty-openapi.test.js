import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { REALTY_ENDPOINTS, REALTY_MCP_TOOLS, REALTY_TOOLS } from '../src/realty/tools.js';
import { openapi } from '../src/api/openapi.js';
import { realtyPaths } from '../src/api/realty-openapi.js';
import * as flex from '../src/realty/flexmls.js';

const J=schema=>({'application/json':{schema}});
const ERR={description:'Error'};
const ok=(description,schema)=>({200:{description,content:J(schema)},401:ERR,429:ERR});
const paths=realtyPaths({ok,J,ERR});
const route=key=>paths[REALTY_ENDPOINTS[key][1]].post;
const request=key=>route(key).requestBody.content['application/json'].schema;
const success=key=>route(key).responses[200].content['application/json'].schema;
const validator=new AjvJsonSchemaValidator();
const accepts=(schema,data)=>validator.getValidator(schema)(data).valid;

test('the public OpenAPI document includes the same routes under bearer authentication',()=>{
  const doc=openapi({tools:[],actions:[],jobs:{},server:'https://example.invalid',version:'1'});
  assert.deepEqual(doc.security,[{bearer:[]}]);
  for(const [url,methods] of Object.entries(paths)) {
    for(const [method,operation] of Object.entries(methods)) {
      const published=doc.paths[url]?.[method];
      assert.equal(published?.operationId,operation.operationId,url);
      assert.equal(published.security,undefined);
      assert.deepEqual(published.requestBody,operation.requestBody);
    }
  }
});

test('every mounted Realty route has a distinct operation, exact scope and live MCP visibility',()=>{
  assert.equal(Object.keys(paths).length,18);
  const discovery=paths['/api/v1/realty'].get;
  assert.equal(discovery['x-permission'],'read');
  assert.equal(discovery.parameters[0].name,'project');
  const status=discovery.responses[200].content['application/json'].schema.properties.connections;
  assert.deepEqual(Object.keys(status.properties).sort(),['flexmls','spark']);
  assert.equal(status.additionalProperties,false);
  const ids=new Set([discovery.operationId]);
  for(const [key,[method,path,permission,needs,name]] of Object.entries(REALTY_ENDPOINTS)){
    const op=paths[path][method.toLowerCase()];
    assert.ok(op.operationId&&!ids.has(op.operationId),key);
    ids.add(op.operationId);
    assert.equal(op['x-permission'],permission);
    assert.equal(op['x-requires-connection'],needs);
    assert.equal(op['x-mcp-tool'],REALTY_MCP_TOOLS.find(t=>t.name===name)?.name);
    assert.equal(request(key).properties.project.type,'integer');
    assert.ok(success(key).properties||success(key).oneOf);
    for(const code of [400,401,403,404,409,429,502,504])assert.ok(op.responses[code],key+' '+code);
    for(const required of REALTY_TOOLS[name].inputSchema.required)
      assert.ok(request(key).required.includes(required),key+' lacks '+required);
  }
});

test('search, statistics and valuation document the alternate inputs and effective limits',()=>{
  const search=request('search');
  assert.equal(accepts(search,{query:'active houses'}),true);
  assert.equal(accepts(search,{property_type_codes:['A'],status_values:['Closed']}),true);
  for(const args of [{},{query:''},{filter:'x'},{property_type_codes:[],status_values:['Closed']},{query:'x',limit:26}])
    assert.equal(accepts(search,args),false);
  const cma=request('cma');
  assert.equal(accepts(cma,{address:'Example Street'}),true);
  assert.equal(accepts(cma,{mls_number:'Z-100',months:36}),true);
  assert.equal(accepts(cma,{months:6}),false);
  assert.equal(accepts(cma,{mls_number:'Z-100',radius_miles:50}),false);
  assert.equal(accepts(request('market_stats'),{location:'Town',report_date:'01/2026',stats:['price']}),true);
  assert.equal(accepts(request('market_report'),{location:'Town',report_date:'2026-01'}),false);
  assert.equal(request('help').properties.top_k.maximum,5);
});

test('the two write routes document their actual gates without altering the shared MCP registry',()=>{
  const crm=request('listing_to_crm');
  const args={project:7,mls_number:'Z-100',contact:{name:'Sample'},role:'seller',confirm:true};
  assert.equal(accepts(crm,args),true);
  for(const patch of [{confirm:false},{confirm:undefined},{contact:{}},{contact:{name:' '}}])
    assert.equal(accepts(crm,{...args,...patch}),false);
  assert.equal(accepts(request('share_link'),{mls_numbers:['Z-100'],confirm:true}),true);
  assert.equal(accepts(request('share_link'),{mls_numbers:['Z-100']}),false);
  assert.equal(accepts(request('share_link'),{mls_numbers:[]}),false);
  assert.equal(REALTY_TOOLS.realty_listing_to_crm.inputSchema.properties.confirm.const,true);
  assert.equal(REALTY_TOOLS.realty_listing_to_crm.inputSchema.properties.contact.required,undefined);
  assert.equal(success('post_draft').properties.published.const,false);
});

test('fixture responses match actual listing, partial media failure, draft, comps and market formats',async()=>{
  const call=async tool=>({
    SemanticSearchListingMetadata:{user_query_decomposed:{property_type:['A'],mls_status:['Active']},
      standard_fields:{sample:{City:{matched_fields:[{Value:'Sampleville'}]}}}},
    MarketStatisticsInventory:{Dates:['01/01/2026'],ActiveListings:['12']},
    MarketStatisticsPrice:{error:'unavailable',message:'Missing price data'},
    ListingsListingSearch:{results:[{Id:'L1',StandardFields:{ListingId:'Z-100'}}]},
    ListingsListPhotos:{error:'unavailable'},ListingsListOpenHouses:[],
  })[tool];
  const subject={mls_number:'Z-100'};
  for(const [key,data] of [
    ['market_stats',await flex.marketStats(call,{location:'Sampleville',stats:['inventory','price']})],
    ['market_report',await flex.marketReport(call,{location:'Sampleville'})],
    ['listing',await flex.listing(call,subject)],['cma',await flex.cma(call,subject)],
    ['post_draft',await flex.postDraft(call,subject)],
    ['search',await flex.search(call,{property_type_codes:['A'],status_values:['Active']})],
    ['hot_sheet',await flex.hotSheetViaMcp(call,{days:3})],
    ['hot_sheet',{via:'spark',days:1,results:[],pagination:null}],
  ])assert.ok(accepts(success(key),data),key);
});
