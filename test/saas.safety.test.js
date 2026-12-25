import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress, publicTarget, safeFetch } from '../src/util/safe-fetch.js';
import { seal, unseal } from '../src/vault.js';
import { sendMail } from '../src/integrations/mail.js';

test('web fetch rejects private, mapped, special-use and alternate-form addresses', async () => {
  for (const address of ['127.0.0.1','10.2.3.4','169.254.169.254','192.168.1.1','100.64.0.1','198.18.0.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:0000::1','2001:0002::1','2001:0db8::1','2002:7f00:1::','3fff::1']) assert.equal(isPublicAddress(address),false,address);
  for (const address of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111','2001:4860:4860::8888']) assert.equal(isPublicAddress(address),true,address);
  for (const url of ['http://127.1','http://2130706433','http://0x7f000001','http://[::1]','http://user:pass@example.com','http://example.com:3306','file:///etc/passwd','http://localhost','http://host.internal']) await assert.rejects(publicTarget(url));
  await assert.rejects(safeFetch('http://169.254.169.254/latest/meta-data'));
});

test('DNS answers are checked as a set and the chosen address is pinned', async () => {
  await assert.rejects(publicTarget('https://example.com',{lookup:async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]}),/Private/);
  const target=await publicTarget('https://example.com',{lookup:async()=>[{address:'8.8.8.8',family:4}]});
  target.lookup('example.com',{all:true},(error,records)=>{assert.equal(error,null);assert.deepEqual(records,[{address:'8.8.8.8',family:4}]);});
  await assert.rejects(publicTarget('https://example.com',{lookup:()=>new Promise(()=>{}),timeoutMs:5}),/timed out/);
});

test('connection ciphertext hides secrets and is bound to its tenant and project', () => {
  const values={token:'secret-test-token',pageId:'12345'};
  const encrypted=seal(values,'1:2:meta');
  assert.equal(JSON.stringify(encrypted).includes(values.token),false);
  assert.deepEqual(unseal(encrypted,'1:2:meta'),values);
  assert.throws(()=>unseal(encrypted,'3:4:meta'));
  assert.throws(()=>unseal({...encrypted,tag:Buffer.alloc(16).toString('base64')},'1:2:meta'));
  assert.throws(()=>unseal(values,'1:2:meta'),/encryption migration/);
});

test('mail rejects injected envelope addresses before opening a connection', async () => {
  const result=await sendMail({from:'sender@example.com',to:'a@example.com\r\nRCPT TO:<intruder@example.com>',subject:'Test'}, {noAuth:true,smtp:{host:'127.0.0.1',port:9}});
  assert.equal(result.sent,false);assert.match(result.reason,/valid sender and recipient/);
});
