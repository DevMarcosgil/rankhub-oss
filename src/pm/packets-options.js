import {fail} from '../crm/store.js';
import {addDays} from './leases.js';
import {fmtDate} from '../field/store.js';

// A virtual label on one release never grants access to another packet or
// a file. The standard section plus two optional labels make three levels.
export function folderParts(value=''){
  if(typeof value!=='string' || value.length>80 || /[\x00-\x1f\x7f]/.test(value))
    fail(400,'Enter a folder path of up to 80 characters.');
  if(!value.trim()) return [];
  const parts=value.split('/').map(s=>s.trim());
  if(parts.length>2 || parts.some(p=>!/^([\p{L}\p{N}][\p{L}\p{N}\p{M} &’'()-]{0,35})$/u.test(p)))
    fail(400,'Choose up to two folder names separated by a slash. Use 1 to 36 characters per name.');
  return parts;
}

// V1 packets store an array of document hashes and one combined detail flag.
// V2 also stores the virtual path and selected sections. No raw file ids.
export function packetOptions(row){
  const saved=JSON.parse(row.documents_json);
  if(Array.isArray(saved)) return {documents:saved,folders:[],payments:!!row.with_detail,contributions:!!row.with_detail};
  if(saved?.version!==2 || !Array.isArray(saved.folders) || !Array.isArray(saved.documents))
    fail(409,'This packet needs a new review.');
  return {documents:saved.documents,folders:saved.folders,payments:saved.payments===true,contributions:saved.contributions===true};
}

export function packetPattern(prior,next,today){
  const settings=packetOptions(prior);
  const days=(a,b)=>Math.round((Date.parse(a)-Date.parse(b))/86400000);
  const start=fmtDate(prior.release_on);
  const duration=days(fmtDate(prior.expires_on),start);
  const offset=Math.max(0,days(start,fmtDate(prior.period_end)));
  const release=addDays(today,Math.min(364,Math.max(0,days(next.end,today)+offset)));
  const expiry=addDays(today,Math.min(365,days(release,today)+duration));
  // Each release requires new explicit document choices and confirmation.
  return {section:prior.section_name,folder:settings.folders.join(' / '),payments:settings.payments,
    contributions:settings.contributions,release,expiry};
}

// Only already-authorized rows ever reach this grouping function.
export function packetTree(packets){
  const roots=new Map();
  for(const packet of packets){
    const key=packet.propertyKey+'-'+packet.start.slice(0,4)+'-'+packet.section;
    if(!roots.has(key)) roots.set(key,{label:packet.property+' · '+packet.start.slice(0,4)+' · '+packet.folder,items:[],children:new Map()});
    let node=roots.get(key);
    for(const label of packet.folders){
      if(!node.children.has(label)) node.children.set(label,{label,items:[],children:new Map()});
      node=node.children.get(label);
    }
    node.items.push(packet);
  }
  return roots;
}
