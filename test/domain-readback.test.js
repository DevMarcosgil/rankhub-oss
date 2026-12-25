import {test} from 'node:test';
import assert from 'node:assert/strict';
import { inspectTarget } from '../scripts/check-domain-home.mjs';

const commit = 'b'.repeat(40);
const health = { ok:true, commit:commit.slice(0,7), worker:{healthy:true}, db:true, migrations:3 };
const home = '<html data-launch-brief><script src="/static/launch-brief.js"></script></html>';
function transport(patch = {}, page = home) {
  return async (url,opts)=>{
    assert.equal(opts.redirect,'error');
    assert.ok(['https://verticalagent.app/','https://verticalagent.app/healthz'].includes(url));
    return url.endsWith('/') ? new Response(page,{ headers:{'content-type':'text/html'} }) : Response.json({...health,...patch});
  };
}
test('remote readback checks the actual homepage, worker, migrations and release before manual gates',async()=>{
  const result=await inspectTarget(commit,3,transport());
  assert.equal(result.home,true);
  assert.equal(result.releaseApproved,undefined);
  for(const delta of [{worker:null},{worker:{healthy:false}},{migrations:2},{commit:'c'.repeat(7)},{db:false},{ok:false}]) {
    await assert.rejects(inspectTarget(commit,3,transport(delta)));
  }
  await assert.rejects(inspectTarget(commit,3,transport({},'<html>Sign in</html>')));
  await assert.rejects(inspectTarget('1234567',3,transport()));
});
