import test from 'node:test';
import assert from 'node:assert/strict';
import {openapi} from '../src/api/openapi.js';
import {config} from '../src/config.js';
import {buildRosNativeShellLocals} from '../src/ros/ros-native-shell.js';
import {toRestCall} from '../src/api/mcp-tools.js';
const spec=()=>openapi({tools:[],jobs:{},actions:[],version:'1',server:'https://example.org'});

test('existing activity and reconciliation routes document disabled and owner-confirmation behavior',()=>{
  const paths=spec().paths;
  const activity=paths['/api/v1/harness/activity']?.get;
  assert.ok(activity?.responses[404]);
  assert.match(activity.description,/HARNESS_PACKAGING/);
  const reconcile=paths['/api/v1/admin/spend-reconcile']?.post;
  assert.ok(reconcile?.responses[403]);
  const body=reconcile.requestBody.content['application/json'].schema;
  assert.equal(body.properties.confirm.default,false);
  assert.deepEqual(body.then.required,['reason']);
  assert.equal(body.properties.reason.minLength,8);
});

test('call tracking documentation follows its flag and preserves session-only write contracts',()=>{
  const previous=config.crm.callTracking;
  try {
    config.crm.callTracking=false;
    assert.equal(spec().paths['/api/v1/phone/lead-sources'],undefined);
    config.crm.callTracking=true;
    const paths=spec().paths;
    assert.ok(paths['/api/v1/phone/lead-sources'].get.parameters.some(p=>p.name==='project'&&p.required));
    for(const route of ['number-channel','call-job']) {
      const write=paths['/api/v1/phone/'+route].post;
      assert.deepEqual(write.security,[{browserSession:[]}]);
      assert.ok(write.requestBody.content['application/json'].schema.required.includes('project'));
    }
    assert.deepEqual(paths['/api/v1/phone/call-job'].post.requestBody.content['application/json'].schema.properties.job_id.type,['integer','null']);
  } finally {config.crm.callTracking=previous;}
});
test('project APIs document manager permissions, destructive confirmations and competitor identifiers',()=>{
  const p=spec().paths, root='/api/v1/projects/{id}';
  assert.ok(p[root].put.requestBody.content['application/json'].schema.properties.location_code.enum.length);
  assert.deepEqual(p[root].delete.requestBody.content['application/json'].schema.required,['confirm_name']);
  assert.ok(p[root+'/keywords/{kid}'].delete);
  assert.ok(p[root+'/competitors'].get);
  assert.ok(p[root+'/competitors'].post.responses[201]);
  assert.equal(p[root+'/competitors/{cid}'].delete.parameters[1].schema.type,'string');
  for(const key of ['docs','openapi.json','changelog'])assert.deepEqual(p['/api/v1/'+key].get.security,[]);
  assert.ok(p['/api/v1/ghl'].get);
  const previous=config.crm.workflowApi;
  try{
    config.crm.workflowApi=false;
    assert.equal(spec().paths['/api/v1/ghl/workflows/'],undefined);
    config.crm.workflowApi=true;
    assert.ok(spec().paths['/api/v1/ghl/workflows/'].get);
    assert.ok(spec().paths['/api/v1/ghl/contacts/{contactId}/workflow/{workflowId}'].delete);
  } finally{config.crm.workflowApi=previous;}
});
test('ROS calls and its log switch into the existing Classic phone tool for the selected business',()=>{
  for(const url of ['/ros/calls','/ros/calls/log']){
    const data=buildRosNativeShellLocals({url},{},{projectId:21});
    assert.equal(data.rosSchema.zones.topbar.classic_toggle_href,'/crm/phone?project=21');
  }
});
test('realty discovery can check route and connection availability without invoking a provider',()=>{
  assert.deepEqual(toRestCall('realty_connections',{project:31}),{method:'GET',path:'/api/v1/realty?project=31'});
  assert.ok(toRestCall('realty_connections',{project:'../31'}).local.isError);
});
