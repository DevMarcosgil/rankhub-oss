import { config } from '../config.js';
import { PRODUCT_NAME } from '../marketing/product.js';
import { statusData } from '../field/status.js';

export function publicService(data) {
  if(data?.db===false) return 'Unavailable';
  if(data?.db!==true || !data.worker || !data.queue || !Number.isInteger(data.queue.failed_recent)) return 'Unknown';
  return data.ok===true && data.worker.healthy===true && data.queue.failed_recent===0 ? 'Operational' : 'Degraded';
}

export function reviewedDocument(kind, raw) {
  if(!['terms','dpa'].includes(kind)) return null;
  let item;
  try { item=JSON.parse(raw)?.[kind]; } catch { return null; }
  if(item?.approved!==true || typeof item.text!=='string' || !item.text.trim() || item.text.length>60000 ||
    typeof item.version!=='string' || !/^[A-Za-z0-9_.-]{1,40}$/.test(item.version)) return null;
  return {title:kind==='terms'?'Terms of service':'Data processing agreement',version:item.version,text:item.text};
}
export async function trustPage(kind,reply) {
  const data=await statusData().catch(()=>null);
  reply.header('Cache-Control','private, no-store');
  return reply.view('public/agency-trust.ejs',{kind,brand:PRODUCT_NAME,
    service:{label:publicService(data),checkedAt:data?.time || new Date().toISOString()},
    document:reviewedDocument(kind,config.trustDocuments)});
}
