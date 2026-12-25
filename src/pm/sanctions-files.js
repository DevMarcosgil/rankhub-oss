import {createHash} from 'node:crypto';
import {parseCsv} from '../util/csv.js';
import {fail} from '../crm/store.js';
import {validId} from './operations-access.js';

// Compare names only. List structure and matching IDs cannot establish freshness or identity.
const tokens=value=>[...new Set(value.normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase().match(/[\p{L}\p{N}]+/gu)||[])].sort();
const aliasKind=/^(?:[afn]\.?k\.?a\.?)$/i;
function rows(text,via){
  if(typeof text!=='string'||!text||Buffer.byteLength(text)>16000000||text.includes('\uFFFD')||text.includes('\0')||
     text.replace(/(?:\r\n?|\n)$/,'').split(/\r\n?|\n/,120001).length>120000)
    fail(400,'Choose a nonempty UTF-8 list of up to 16 MB and 120,000 rows.');
  let result;
  try{
    result=parseCsv(text.replace(/^\uFEFF/,''),{maxBytes:16000000,strictQuotes:true});
  }catch{ /* Reject the entire comparison on malformed CSV. */ }
  // Full Treasury rows have 12 SDN or 5 ALT columns. Preserve the existing
  // four-column SDN input, but never accept a mixture of full and short rows.
  const width=result?.[0]?.length;
  if(!(via==='Alias'?width===5:width===12||width===4)||result.length>120000||result.some(row=>row.length!==width))
    fail(400,via==='Alias'?'Check ALT.csv for incomplete rows or malformed CSV.':'Check SDN.csv for incomplete rows or malformed CSV.');
  return result;
}

export function scanNames(name,sdn,alt=''){
  if(typeof name!=='string'||name.length>180||!/\p{L}/u.test(name))
    fail(400,'Enter the complete name to compare.');
  const wanted=tokens(name);
  if(wanted.join('').length<2) fail(400,'Enter the complete name to compare.');
  const entries=new Map(),aliasIds=new Set(),hits=[];
  for(const [via,text] of [['Primary',sdn],['Alias',alt]]){
    if(via==='Alias'&&text==='') continue;
    for(const [uid,second,type,fourth] of rows(text,via)){
      const label=via==='Primary'?second:fourth;
      if(label.length>800||label.trim()==='-0-'||!/[\p{L}\p{N}]/u.test(label))
        fail(400,via==='Primary'?'Check SDN.csv for missing names.':'Check ALT.csv for missing alias names.');
      if(via==='Primary'){
        // A company often has the Treasury null marker for its type.
        if(!validId(uid)||entries.has(uid)||aliasKind.test(type.trim())||
           (type.trim()!=='-0-'&&!/\p{L}/u.test(type))||fourth.length>1000||!/\p{L}/u.test(fourth))
          fail(400,'Check SDN.csv for missing fields, duplicate IDs or invalid rows.');
        entries.set(uid,{primary:label,program:fourth});
      }else{
        if(!entries.has(uid)||!validId(second)||aliasIds.has(second)||!aliasKind.test(type.trim()))
          fail(400,'Check ALT.csv for duplicate or invalid aliases and use SDN.csv from the same release.');
        aliasIds.add(second);
      }
      const parts=tokens(label);
      const common=wanted.filter(word=>parts.includes(word)).length;
      if(!common||(common<2&&Math.min(wanted.length,parts.length)>1)) continue;
      if(hits.length>=500) fail(422,'This search has over 500 possible matches. Use a more specific name and check the official search.');
      hits.push({uid,...entries.get(uid),via,label,match:common===wanted.length&&common===parts.length?'Same words':'Shared words'});
    }
  }
  return {method:'normalized-words-v1',primary:entries.size,aliases:aliasIds.size,
    sdn:createHash('sha256').update(sdn).digest('hex'),alt:alt?createHash('sha256').update(alt).digest('hex'):null,hits};
}

export function file(v){
  if(v===undefined) return '';
  if(typeof v==='string') return v;
  if(!v?.upload||!Buffer.isBuffer(v.buffer)) fail(400,'Choose just one file per list.');
  if(!v.buffer.length){
    if(!v.filename) return ''; // An unselected browser file input.
    fail(400,'The selected CSV file is empty. Choose a nonempty list.');
  }
  return v.buffer.toString('utf8');
}
