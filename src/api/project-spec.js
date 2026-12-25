// The manager mutations in api/v1.js use a project-scoped identifier.
// Competitors accept a domain as well as the integer watch-list identifier.
import { LOCATIONS } from '../data/locations.js';
import { config } from '../config.js';

export function projectPaths({ok,ERR,J,idParam}){
  const text={type:'string',minLength:1};
  const obj=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
  const list=(items,maxItems)=>({type:'array',items,...(maxItems?{maxItems}:{})});
  const manager='Workspace owner or admin with write scope. Requests apply to the selected project only.';
  const response=description=>({...ok(description),400:ERR,403:ERR,404:ERR});
  const change=(operationId,summary,parameters,schema)=>({
    operationId,summary,parameters,description:manager,...(schema?{requestBody:{required:true,content:J(schema)}}:{}),
    responses:response('Result of the change'),
  });
  const domain={type:'string',minLength:3,maxLength:191};
  const contacts=['contactId','workflowId'].map(idParam);
  const root='/api/v1/projects/{id}';
  const update={...obj({
    name:{...text,maxLength:191},
    location_code:{type:'integer',enum:[...new Set(LOCATIONS.map(l=>l.code))]},
    service_areas:{...obj({cities:list({type:'string',pattern:"^[A-Za-z][A-Za-z .,'-]{1,60}$"},30),
      zips:list({type:'string',pattern:'^[0-9]{5}$'},50)}),description:'Replaces both lists. An omitted list is cleared.'},
  }),minProperties:1};
  const remove=change('deleteProject','Permanently delete the project after confirming its name',[idParam()],
    obj({confirm_name:text},['confirm_name']));
  remove.responses[409]=ERR;
  const add=change('addCompetitors','Watch competing domains up to the project limit',[idParam()],
    {...obj({domain,domains:{...list(domain),minItems:1}}),anyOf:[{required:['domain']},{required:['domains']}]});
  add.responses[201]={description:'New watch entries added',content:J({type:'object'})};
  return {
    '/api/v1/changelog':{get:{operationId:'developerChangelog',summary:'Recent developer changes',security:[],responses:ok('Public changelog')}},
    '/api/v1/docs':{get:{operationId:'apiDocs',summary:'Human-readable API guide',security:[],
      responses:{200:{description:'Public guide',content:{'text/html':{schema:{type:'string'}}}}}}},
    '/api/v1/openapi.json':{get:{operationId:'apiSpec',summary:'OpenAPI specification for this server',security:[],responses:ok('OpenAPI document')}},
    [root]:{
      get:{operationId:'getProject',summary:'One project',parameters:[idParam()],responses:{...ok('Project'),404:ERR}},
      put:change('updateProject','Update the name, location or service areas. Domain is fixed.',[idParam()],update),
      delete:remove,
    },
    [root+'/keywords/{kid}']:{delete:change('deleteKeyword','Stop tracking a keyword and retain past rank checks',[idParam(),idParam('kid')])},
    [root+'/competitors']:{
      get:{operationId:'listCompetitors',parameters:[idParam()],summary:'List watched competitors',responses:response('Watched domains')},
      post:add,
    },
    [root+'/competitors/{cid}']:{delete:change('deleteCompetitor','Stop watching a competitor',
      [idParam(),{...idParam('cid'),description:'Watch ID or domain name',schema:text}])},
    '/api/v1/ghl':{get:{operationId:'ghlIndex',summary:'Enabled compatible CRM routes and permission classes',responses:ok('Route catalog')}},
    ...(config.crm?.workflowApi?{
      '/api/v1/ghl/workflows/':{get:{operationId:'listLocationWorkflows',summary:'List workflows and publication status',
        parameters:[{name:'locationId',in:'query',schema:text}],responses:response('Workflows')}},
      '/api/v1/ghl/contacts/{contactId}/workflow/{workflowId}':{
        post:{operationId:'enrollContact',summary:'Enroll a contact in a published workflow with write scope',parameters:contacts,responses:response('Enrollment decision')},
        delete:{operationId:'cancelContactWorkflow',summary:'Cancel a contact’s active workflow with write scope',parameters:contacts,responses:response('Number removed')},
      },
    }:{}),
  };
}
