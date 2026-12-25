import {createHmac,randomBytes,randomInt,timingSafeEqual} from 'node:crypto';
import {config} from '../config.js';
import {hashToken} from '../util/token-hash.js';

// A fresh random passcode is shown once. The link token itself is required to
// verify it, so neither part is recoverable from the invitation table.
const digits=value=>typeof value==='string'&&value.length<=20?value.replace(/[ -]/g,''):'';
export function issueCode(token){
  const value=String(randomInt(1e12)).padStart(12,'0');
  return {code:value.match(/.{4}/g).join('-'),digest:hashToken(token+':'+value)};
}
const same=(a,b)=>typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function checkCode(token,input,expected){
  const value=digits(input);
  return /^\d{12}$/.test(value)&&same(hashToken(token+':'+value),expected);
}

// This proof is scoped to this invitation only. It conveys no user session.
// Use an ephemeral key for development if the app has no configured secret.
const key=config.sessionSecret||randomBytes(32);
const age=30*60;
const cookieName=hash=>'rh_lease_'+hash.slice(0,16);
const proof=(hash,expiry)=>createHmac('sha256',key).update('lease-code:'+hash+':'+expiry).digest('hex');
export function allowReview(reply,token,base){
  const hash=hashToken(token);
  const expiry=Date.now()+age*1000;
  reply.setCookie(cookieName(hash),expiry+'.'+proof(hash,expiry),{
    path:base,secure:config.isProd()||config.appUrl.startsWith('https://'),httpOnly:true,sameSite:'strict',maxAge:age
  });
}
export function hasAccess(req,hash){
  const cookie=req.cookies?.[cookieName(hash)];
  if(typeof cookie!=='string'||!/^\d{13}\.[a-f0-9]{64}$/.test(cookie)) return false;
  const [expiry,mac]=cookie.split('.');
  return Number(expiry)>Date.now()&&same(proof(hash,expiry),mac);
}
