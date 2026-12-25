import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {centsOf,dateOf} from '../field/store.js';
import {fail} from '../crm/store.js';
import {proofImage} from './applications-image.js';

let readers=0;
async function localText(bytes,pdf){
  if(readers>=2) fail(429,'The invoice reader is busy. Try again shortly.');
  readers++;
  try{
    // Only stdin carries user data. Do not inherit database credentials, create
    // temporary files, accept filenames or surface native parser diagnostics.
    const args=pdf?['/usr/bin/pdftotext','-f','1','-l','4','-layout','-enc','UTF-8','-','-']:
      ['/usr/bin/tesseract','stdin','stdout','-l','eng','--psm','6'];
    return await new Promise((resolve,reject)=>{
      const child=execFile('/usr/bin/prlimit',['--as=536870912','--cpu=6','--fsize=0','--nofile=64','--core=0','--',...args],
        {timeout:8000,killSignal:'SIGKILL',maxBuffer:65536,cwd:'/',env:{OMP_THREAD_LIMIT:'1',LANG:'C.UTF-8',PATH:'/usr/bin:/bin'}},
        (error,stdout)=>error?reject(error):resolve(stdout));
      child.stdin.on('error',()=>{});
      child.stdin.end(bytes);
    });
  }catch{
    fail(422,'Local document reading failed or is unavailable. Paste the invoice text instead.');
  }finally{readers--;}
}

function fields(text){
  if(/\b(?:credit (?:memo|note)|paid in full|invoice paid|already paid|payment received|EUR|GBP|CAD|AUD|NZD|INR|JPY|CHF|MXN|CNY)\b|[€£¥₹]/i.test(text))
    fail(422,'Use an unpaid US dollar invoice. Check credits, payments and other currencies separately.');
  const sets={number:new Set(),amount:new Set(),date:new Set(),due:new Set(),vendor:new Set()};
  // pdftotext -layout preserves columns. Split only before recognizable
  // labels, keeping the spaces between a label and its value intact.
  const rows=text.split(/[\r\n\f]+/).filter(row=>row.length<=512).flatMap(row=>
    row.split(/\s{2,}(?=(?:invoice|inv\.|date|due|issued|payment due|grand total|total|amount due|balance due|vendor|seller|supplier)\b)/i));
  for(const raw of rows){
    const line=raw.trim().replace(/\s+/g,' ');
    if(!line||line.length>256) continue;
    let m;
    if((m=/^(?:vendor|seller|from|supplier)\s*:\s*(.{1,100})$/i.exec(line))) sets.vendor.add(m[1]);
    if((m=/^(?:invoice|inv\.?)\s*(?:number|no\.?|#|id|:)\s*[:#]?\s*([a-z0-9][a-z0-9./_-]{0,59})$/i.exec(line))) sets.number.add(m[1]);
    if((m=/^(invoice date|date issued|issued|date|due date|date due|due|payment due)[ :]+(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})$/i.exec(line))){
      const key=/due/i.test(m[1])?'due':'date';
      try{sets[key].add(dateOf(m[2]));}catch{sets[key].add('');}
    }
    if((m=/^(?:grand total|invoice total|total due|total amount due|total amount|amount due|balance due|total)[ :]+(.+)$/i.exec(line))){
      if(/^(?:USD\s*)?\$?\s*[-−(]/i.test(m[1])) fail(422,'Check credits separately. Use a positive invoice total.');
      let n;
      try{n=centsOf(m[1].replace(/^USD\s*/i,'').replace(/\s*USD$/i,'').replace(/^\$\s*/,'$'));}catch{sets.amount.add('');continue;}
      if(!n) fail(422,'Check the payment balance. Use an unpaid invoice with a positive total.');
      sets.amount.add(Math.floor(n/100)+'.'+String(n%100).padStart(2,'0'));
    }
  }
  const data=Object.fromEntries(Object.entries(sets).map(([key,values])=>[key,values.size===1?[...values][0]:'']));
  if(!data.amount&&!data.date&&!data.number&&!sets.number.size&&!sets.amount.size)
    fail(422,'No labeled invoice fields found. Paste text with the invoice number, invoice date and total.');
  return data;
}

export async function parseInvoice({text='',document='',kind}){
  if(typeof text!=='string'||typeof document!=='string'||text.length>20000||document.length>600000||
      Boolean(text.trim())===Boolean(document)) fail(400,'Provide one small file or up to 20,000 characters of invoice text.');
  let bytes=Buffer.from(text),method='Pasted text';
  if(document){
    if(kind==='pdf'){
      if(!/^[A-Za-z0-9+/]+={0,2}$/.test(document)) fail(400,'Invalid PDF file.');
      bytes=Buffer.from(document,'base64');
      if(!bytes.subarray(0,5).equals(Buffer.from('%PDF-'))||!bytes.subarray(-1024).includes('%%EOF')||bytes.includes('/Encrypt'))
        fail(400,'Choose an unencrypted PDF with selectable text.');
      method='Searchable PDF';
    }else if(kind==='png'){
      bytes=Buffer.from(proofImage(document),'base64');
      method='Photo OCR';
    }else fail(400,'Choose a PDF, JPEG or PNG.');
    text=await localText(bytes,kind==='pdf');
  }
  if(/[\u0000-\u0008\u000b\u000e-\u001f\u202a-\u202e\u2066-\u2069]/.test(text)) fail(400,'Remove non-printing characters and try again.');
  return {...fields(text),method,hash:createHash('sha256').update(bytes).digest('hex')};
}
