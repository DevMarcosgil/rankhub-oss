import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from '@cantoo/pdf-lib';
import { parseCsv } from '../src/util/csv.js';
import { crc32 } from '../src/util/zip-store.js';
import { download, workbookTitles } from '../src/learn/downloads.js';

const course = {id:'realty'};
const secret = 'private-learning-bookmark';
const pick = {round:1, heading:'Choose a market', key:'bay', choice:'=A1+5',
  feedback:{title:'Measure first', text:'Compare "like" areas,\nthen act.', lesson:'Check turnover.'},
  metrics:[{label:'Available',value:'$12,005'}]};
const history = Array.from({length:6}, (_,i) => ({
  day:'2026-01-01', seed:0, score:i, won:false, title:'Try again', journal:[pick],
}));
const progress = {track:'realty',sessions:8,playing:true,seed:0,journal:[pick,{...pick,round:2,key:undefined}],
  history,books:[{label:secret}],checks:{private:secret},name:secret};

async function get(kind, track, mine) {
  const reply = { headers:{},
    type(mime) { this.mime=mime; return this; },
    header(k,v) { this.headers[k.toLowerCase()]=v; return this; },
    send(body) { this.body=body; return this; },
  };
  const response = await download(reply,kind,track,mine);
  assert.equal(response,reply);
  assert.match(reply.headers['content-disposition'],/^attachment; filename="[a-z0-9.-]+"$/);
  return reply;
}
function rows(text) {
  const [keys,...data] = parseCsv(text,{strictQuotes:true});
  return data.map(row => Object.fromEntries(keys.map((key,i)=>[key,row[i]])));
}

test('offline practice is a standalone HTML attachment independent of learner records',async()=>{
  for(const [track,mine] of [[null,null],[course,progress]]){
    const {body,mime,headers}=await get('field',track,mine);
    assert.equal(mime,'application/octet-stream');
    assert.equal(headers['content-disposition'],'attachment; filename="market-campaign.html"');
    assert.equal(headers['x-content-type-options'],'nosniff');
    assert.ok(Buffer.isBuffer(body));
    assert.match(body.toString('utf8'),/<!doctype html>/i);
    assert.ok(!body.includes(secret));
    assert.doesNotMatch(body.toString('utf8'),/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["'](?!data:)/i);
  }
  await assert.rejects(get(['field'],null,null),{crm:true,statusCode:400});
});

test('report includes the active decisions and five latest attempts, preserving replays with identical seeds', async () => {
  const {body,mime} = await get('report',course,progress);
  assert.match(mime,/^text\/csv/);
  assert.ok(!body.includes(secret));
  const data = rows(body);
  assert.deepEqual(data.map(x=>x.Attempt),['9','9','8','7','6','5','4']);
  assert.equal(data[0].Status,'In progress');
  assert.equal(data[0].Seed,'0');
  assert.equal(data[0]['Choice ID'],'bay');
  assert.equal(data[0].Choice,"'=A1+5");
  assert.equal(data[0].Feedback,pick.feedback.text);
  assert.equal(data[0].Lesson,pick.feedback.lesson);
  assert.match(data[0].Metrics,/Available.*\$12,005/);
  assert.equal(data[1]['Choice ID'],'');
  assert.equal(data[2].Score,'0');
  assert.equal(data[2].Won,'No');
  assert.equal(data[2].Status,'Complete');
});

test('completed run in the current snapshot is already in history, and new runs still have an identifier', async () => {
  const done = {...progress,playing:false,result:history[0],journal:history[0].journal};
  assert.equal(rows((await get('report',course,done)).body).length,5);
  const fresh = {...progress,sessions:0,journal:[],history:[]};
  const pending = rows((await get('report',course,fresh)).body);
  assert.equal(pending.length,1);
  assert.equal(pending[0].Attempt,'1');
  assert.equal(pending[0].Choice,'');
  assert.equal(rows((await get('report',course,{...fresh,playing:false})).body).length,0);
});

test('unknown downloads, non-scalar kinds, unsupported tracks and mismatched personal snapshots fail closed', async () => {
  for (const [kind,track,mine] of [
    ['unknown'], [['seller']], ['letter'], ['a4',null], ['report',null,progress], ['report',course,null],
    ['report',{id:'studio'},progress], ...['../other','constructor','__proto__',['roof'],'roof\n'].map(id=>['letter',{id}]),
  ]) await assert.rejects(get(kind,track,mine), {crm:true,statusCode:400});
});

// Read the flat, stored ZIP independently. Match each local payload to its checksum and original PDF.
function files(zip) {
  const entries = new Map();
  let at=0;
  while (zip.readUInt32LE(at)===0x04034b50) {
    assert.equal(zip.readUInt16LE(at+8),0);
    const endName = at+30+zip.readUInt16LE(at+26);
    const name = zip.toString('utf8',at+30,endName);
    const start = endName+zip.readUInt16LE(at+28);
    const data = zip.subarray(start,start+zip.readUInt32LE(at+18));
    assert.equal(crc32(data),zip.readUInt32LE(at+14));
    entries.set(name,data);
    at=start+data.length;
  }
  assert.equal(zip.readUInt32LE(at),0x02014b50);
  assert.equal(zip.readUInt16LE(zip.length-12),entries.size);
  return entries;
}

test('customer ZIP contains just printing instructions and the same sixteen fillable PDFs as individual downloads', async () => {
  const {body,mime} = await get('collection',null,progress);
  assert.equal(mime,'application/zip');
  assert.ok(body.length<20_000_000 && !body.includes(secret));
  const entries=files(body);
  assert.equal(entries.size,17);
  const guide=entries.get('README.txt').toString();
  assert.match(guide,/actual size/i);
  assert.doesNotMatch(guide,/seller checklist|etsy\.com|listing draft/i);
  assert.deepEqual(Object.keys(workbookTitles).sort(),['agency','dispatch','districts','realty','roof','runway','shop','studio']);
  for (const [id,title] of Object.entries(workbookTitles)) {
    assert.ok(guide.includes(title));
    for (const kind of ['letter','a4']) {
      const name=id+'-'+kind+'.pdf';
      const file=await get(kind,{id},null);
      const original=await readFile(new URL('../data/play-learn/'+name,import.meta.url));
      assert.equal(file.mime,'application/pdf');
      assert.ok(file.body.equals(original) && entries.get(name).equals(original));
      const pdf=await PDFDocument.load(file.body);
      assert.equal(pdf.getTitle(),title+' | '+(kind==='a4'?'A4':'US Letter')+' workbook');
      assert.equal(pdf.getPageCount(),6);
      assert.ok(pdf.getForm().getFields().length>0);
      const [w,h]=kind==='a4'?[595,842]:[612,792];
      for (const page of pdf.getPages()) {
        assert.ok(Math.abs(page.getWidth()-w)<1 && Math.abs(page.getHeight()-h)<1);
      }
    }
  }
});

test('owner draft has buyer-facing AI disclosure, design and rights review and Etsy sources, no personal content', async () => {
  const {body,mime}=await get('seller',null,progress);
  assert.match(mime,/^text\/plain/);
  assert.ok(!body.includes(secret));
  for (const title of Object.values(workbookTitles)) assert.ok(body.includes(title));
  assert.match(body,/AI was used/i);
  assert.match(body,/original design/i);
  assert.match(body,/commercial rights/i);
  for (const path of ['help.etsy.com/hc/en-us/articles/115015628347','www.etsy.com/legal/creativity/','www.etsy.com/legal/fees/']) {
    assert.ok(body.includes('https://'+path));
  }
});
test('instructor download contains the same workshop and all worked examples as the guide',async()=>{
 const guide=await get('instructor',null,progress);
 assert.deepEqual(guide.body.toString(),await readFile('docs/wire-in/play-and-learn.md','utf8'));
 assert.match(guide.body.toString(),/Workshop case 17/);
 assert.ok(!guide.body.toString().includes(secret));
});
test('the Docker context ships only the dedicated Play & Learn PDF directory outside public', async()=>{
 const lines=(await readFile('.dockerignore','utf8')).trim().split(/\r?\n/);
 assert.ok(lines.includes('*.pdf'));
 assert.ok(lines.indexOf('!data/play-learn/*.pdf')>lines.indexOf('*.pdf'));
});
