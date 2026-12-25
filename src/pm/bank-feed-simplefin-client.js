// SimpleFIN Bridge, https://www.simplefin.org/protocol-v1.html.
// A setup token encodes a claim URL. Never follow an arbitrary decoded URL,
// credential URL, redirect, organization or currency link.
import {fail} from '../crm/store.js';
import {cleanText,parseAmountCents,addDedupeKeys} from '../books/bank-parse.js';
import {digest} from './bank-feed.js';

const base='https://bridge.simplefin.org/simplefin';
const claimError='The setup token could not be claimed safely. It might have been used already. Revoke it in SimpleFIN Bridge and create a new one.';
const readError='SimpleFIN did not return a complete response. Nothing was imported. Check Bridge and retry.';
const invalid=()=>fail(502,readError);
export function claimPath(token){
  const bad=()=>fail(400,'Paste a new setup token from SimpleFIN Bridge. Do not paste a password or an access URL.');
  if(typeof token!=='string'||token.length>4096||!/^[a-zA-Z0-9+/]+={0,2}$/.test(token.trim()))bad();
  const bytes=Buffer.from(token.trim(),'base64');
  const decoded=bytes.toString('utf8');
  if(bytes.toString('base64').replace(/=+$/,'')!==token.trim().replace(/=+$/,''))bad();
  const match=/^https:\/\/bridge\.simplefin\.org\/simplefin\/claim\/([A-Za-z0-9._~-]{1,2048})$/.exec(decoded);
  if(!match||match[0]!==decoded||match[1]==='.'||match[1]==='..')bad();
  return '/claim/'+match[1];
}
function basicCredentials(raw){
  const m=/^https:\/\/([a-zA-Z0-9._~%+!=-]{1,512}):([a-zA-Z0-9._~%+!=-]{1,1024})@bridge\.simplefin\.org\/simplefin\/?$/.exec(raw.trim());
  if(!m)throw new Error('invalid_access');
  const user=decodeURIComponent(m[1]),password=decodeURIComponent(m[2]);
  if(!/^[!-~]+$/.test(user)||user.includes(':')||!/^[!-~]+$/.test(password))throw new Error('invalid_access');
  return Buffer.from(user+':'+password).toString('base64');
}
async function bounded(response,max){
  if(Number(response.headers.get('content-length'))>max)throw new Error('too_large');
  const parts=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>max)throw new Error('too_large');
    parts.push(chunk);
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
}
export async function claimBridge(path,transport){
  try{
    const response=await transport(base+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
      headers:{Accept:'text/plain'},credentials:'omit',cache:'no-store'});
    if(response.status!==200||response.redirected)throw new Error('claim_denied');
    return basicCredentials(await bounded(response,4096));
  }catch{
    // Do not surface a URL, provider payload or network exception.
    fail(502,claimError);
  }
}
async function accounts(secret,filters,transport){
  let data;
  try{
    const url=base+'/accounts?'+new URLSearchParams(filters);
    const response=await transport(url,{method:'GET',redirect:'error',credentials:'omit',cache:'no-store',
      headers:{Accept:'application/json',Authorization:'Basic '+secret},signal:AbortSignal.timeout(15000)});
    if(response.redirected)invalid();
    if(response.status===403)fail(409,'Bridge access was denied. Check access in SimpleFIN and reconnect if revoked.');
    if(response.status===402)fail(409,'SimpleFIN requires account attention. Check your Bridge subscription.');
    if(response.status===429)fail(409,'SimpleFIN has limited requests. Wait before trying again.');
    if(response.status!==200)invalid();
    data=JSON.parse(await bounded(response,1024*1024));
  }catch(error){
    if(error.crm)throw error;
    invalid();
  }
  // Both versions can return data together with errors. Do not treat a partial
  // account listing as complete, and never echo the provider's freeform text.
  if(!Array.isArray(data?.accounts)||data.accounts.length>100)invalid();
  for(const list of [data.errors,data.errlist]){
    if(list===undefined)continue;
    if(!Array.isArray(list))invalid();
    if(list.some(e=>['con.auth','gen.auth'].includes(e?.code)))
      fail(409,'SimpleFIN needs you to verify access. Sign in to Bridge and check the connection.');
    if(list.length)invalid();
  }
  return data.accounts;
}
const validRef=id=>typeof id==='string'&&id.length>0&&id.length<=256&&id.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(id);
function safeLabel(s,limit,secret){
  const credentials=Buffer.from(secret,'base64').toString('utf8');
  const password=credentials.slice(credentials.indexOf(':')+1);
  if(s.includes(secret)||s.includes(credentials)||(password.length>=8&&s.includes(password))||
    /bridge\.simplefin\.org|https?:\/\/[^\s/]+@/i.test(s))invalid();
  return cleanText(s,limit).replace(/\d{5,}/g,n=>'••••'+n.slice(-4));
}
export async function listBridgeAccounts(secret,transport){
  const rows=await accounts(secret,{'balances-only':'1'},transport);
  const result=[];
  for(const a of rows){
    if(a?.currency!=='USD')continue;
    if(!validRef(a.id)||result.some(r=>r.id===a.id)||typeof a.name!=='string')invalid();
    result.push({id:a.id,name:safeLabel(a.name,80,secret)||'USD account',key:digest('simplefin:'+a.id)});
  }
  return result;
}
export function windowFor(input){
  const unix=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)?Date.parse(value+'T00:00:00Z')/1000:NaN;
  const start=unix(input.start),end=unix(input.end);
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<946684800||end>Math.floor(Date.now()/1000)||
    end<start||end-start>=90*86400||new Date(start*1000).toISOString().slice(0,10)!==input.start||
    new Date(end*1000).toISOString().slice(0,10)!==input.end)
    fail(400,'Choose a valid range of 1–90 days through today (UTC).');
  return {'start-date':String(start),'end-date':String(end+86400)};
}
export async function readBridgeLines(secret,source,period,bank,transport){
  const choices=await accounts(secret,{...period,account:source.id},transport);
  const matches=choices.filter(a=>a?.id===source.id);
  if(matches.length!==1||matches[0].currency!=='USD')
    fail(409,'The mapped USD account is unavailable. Check the connection before importing.');
  const items=matches[0].transactions;
  if(!Array.isArray(items))invalid();
  if(items.length>500)fail(409,'More than 500 transactions were returned. Choose a shorter period.');
  const rows=[],seen=new Set();
  let skipped=0;
  for(const item of items){
    if(!item||typeof item!=='object')invalid();
    if(item.pending===true||item.posted===0){skipped++;continue;}
    if((item.pending!==undefined&&item.pending!==false)||!Number.isSafeInteger(item.posted)||
      item.posted<Number(period['start-date'])||item.posted>=Number(period['end-date'])||
      !validRef(item.id)||seen.has(item.id)||typeof item.amount!=='string'||!/^[-+]?\d{1,13}(\.\d{1,12})?$/.test(item.amount)||
      typeof item.description!=='string'||!item.description.isWellFormed())invalid();
    seen.add(item.id);
    let cents;
    try{cents=Number(parseAmountCents(item.amount));}catch{invalid();}
    if(!cents){skipped++;continue;}
    // An adapter's transaction ID is unique only within its source account.
    // Hash the pair so no raw source or transaction identifiers leave the grant.
    rows.push({fitid:'sf:'+digest(JSON.stringify([source.id,item.id])),posted_on:new Date(item.posted*1000).toISOString().slice(0,10),
      amount_cents:cents,payee:safeLabel(item.description,255,secret),memo:''});
  }
  return {rows:addDedupeKeys(bank,rows,{format:'ofx'}),skipped};
}
