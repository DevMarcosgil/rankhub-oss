import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

const signature = (context, head, secret) => createHmac('sha256',secret)
  .update(JSON.stringify(['rankhub.brief.v1',context,head])).digest('hex');

export function issueBrief(context, brief, secret, now = Date.now()) {
  if (!secret) throw new Error('Harness signing key missing');
  const head = now + '.' + createHash('sha256').update(JSON.stringify(brief)).digest('hex');
  return head + '.' + signature(context,head,secret);
}

export function validBrief(proof, context, secret, now = Date.now()) {
  if (!secret || typeof proof !== 'string' || !/^\d{1,16}\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(proof)) return false;
  const [time, hash, mac] = proof.split('.');
  return now >= Number(time) && now - Number(time) < 900000 &&
    timingSafeEqual(Buffer.from(mac),Buffer.from(signature(context,time+'.'+hash,secret)));
}

export function invalidScope(args) {
  return !!((args.project != null && args.project_domain) ||
    Object.keys(args).some(k => /^project/i.test(k) && !['project','project_domain'].includes(k)) ||
    Object.keys(args.params || {}).some(k => /^project(_?id|_?domain)?$/i.test(k)));
}

export function structuredArgs(args) {
  const encode = obj => Object.fromEntries(Object.entries(obj).map(([k,v]) =>
    [k, ['tasks','checklist','tool_families','evidence'].includes(k) && v && typeof v === 'object' ? JSON.stringify(v) : v]));
  return {...encode(args), ...(args.params ? {params:encode(args.params)} : {})};
}

const unavailable = error => ({status:503,body:{error}});
export async function guardCall({record,active,execute}) {
  try { await record('intent'); } catch { return unavailable('audit_unavailable'); }
  let result;
  try {
    await active();
  } catch (e) {
    result = e.code === 'harness_paused' ? {status:423,body:{error:'harness_paused'}} : unavailable('control_unavailable');
  }
  if (!result) {
    try { result = await execute(); }
    catch { result = unavailable('outcome_uncertain'); }
  }
  try {
    await record(result.body?.error === 'outcome_uncertain' ? 'uncertain' :
      result.status >= 400 ? 'refused' : result.status === 202 ? 'queued' : 'returned', result.status);
  } catch {
    return unavailable('outcome_uncertain');
  }
  return result;
}
