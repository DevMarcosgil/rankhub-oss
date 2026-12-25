import {createHmac} from 'node:crypto';
import {config} from '../config.js';

// Use the vault secret under a dedicated domain, never a public hash of a phone.
// Production already requires this key to read the guest's encrypted answers.
export function callDigest(s,domain,value){
  const key=process.env.CONNECTOR_ENCRYPTION_KEY||(!config.isProd()&&config.sessionSecret);
  if(!key)throw new Error('A persistent key is required for leasing call privacy.');
  return createHmac('sha256',key).update(JSON.stringify(['pm-calls-v1',s.workspaceId,s.projectId,domain,value])).digest('hex');
}
