#!/usr/bin/env node
// Requires only Node.js and the two portable proof modules. No database or secret.
import {readFile} from 'node:fs/promises';
import {verifyExport} from '../src/harness/checkpoint-archive.js';
const [bundle,receipt,publicKey,workspace,day]=process.argv.slice(2);
if(process.argv.length!==7) {
  console.error('Usage: node scripts/verify-harness-export.mjs EXPORT RECEIPT PUBLIC_KEY WORKSPACE_ID YYYY-MM-DD');
  process.exitCode=2;
} else {
  try {
    const [data,proof,pem]=await Promise.all([bundle,receipt,publicKey].map(file=>readFile(file,'utf8')));
    console.log(JSON.stringify(verifyExport(JSON.parse(data),JSON.parse(proof),pem,Number(workspace),day)));
  } catch(e) {
    console.error(JSON.stringify({ok:false,code:e.archive ? e.code : 'invalid_files_or_key'}));
    process.exitCode=1;
  }
}
