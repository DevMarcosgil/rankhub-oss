import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { LAUNCH_FLAGS, transitionDarkFlag } from '../src/launch/owner-gates.js';

const names = ['BILLING_STRIPE_ENABLED','BILLING_STRIPE_LIVE','BILLING_STRIPE_PRO_PRICE','BILLING_STRIPE_AGENCY_PRICE',
  'BILLING_STRIPE_WEBHOOK_SECRET','BILLING_STRIPE_SECRET_KEY','BILLING_STRIPE_CONNECT_ACCOUNTS'];

test('hosting forwards only explicit billing parameters and never activates the provider by default', () => {
  const script = `
import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('deploy','scripts/deploy.py')
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
keys=json.loads(sys.argv[1])
base={k:'fixture' for k in ['RANKHUB_SESSION_SECRET','RANKHUB_CONNECTOR_ENCRYPTION_KEY','RANKHUB_JOBS_KEY','RANKHUB_OWNER_PASSWORD']}
default=m.env_vars(base,'mysql://test')[0]
explicit=m.env_vars({**base,**{'RANKHUB_'+k:'1' for k in keys}},'mysql://test')[0]
print(json.dumps([k for k in keys if k in default or explicit.get(k)!='1' or k in m.FEATURES_ON]))
`;
  const missing=JSON.parse(execFileSync('python3',['-c',script,JSON.stringify(names)],{encoding:'utf8'}).trim().split('\n').pop());
  assert.deepEqual(missing,[]);
});

test('provider activation and live mode cannot be granted by the workspace panel', () => {
  for(const name of names.slice(0,2)){
    const flag=LAUNCH_FLAGS.find(f=>f.env===name);
    assert.equal(flag?.serverOnly,true);
    assert.equal(flag.defaultEnabled,false);
    assert.throws(()=>transitionDarkFlag({flag_key:flag.key,staging_verified:true},{enable:true,stagingVerified:true,userId:1}),/unknown_flag_key/);
  }
});
