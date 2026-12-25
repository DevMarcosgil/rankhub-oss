import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ensureTestDb } from './helpers.js';
import { q,closePool } from '../src/db.js';
import { matchesCampaignSchema } from '../src/migration-compat.js';

before(async()=>{await ensureTestDb();});
after(closePool);

const sources=['741_stripe_checkout','752_monthly_market_reports','759_twilio_voice_bridge','766_agency_launch','771_license_filing_cycles'];
function pair(stem) {
  const name=stem+'.sql';
  const sql=readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8').replace(/\r\n/g,'\n');
  const old=sql.replaceAll(' ENGINE=InnoDB;',';').replace(/(?:ALTER TABLE ros_\w+ ADD COLUMN .+;\n?)+/g,block=>{
    const rows=block.trim().split('\n');
    const table=rows[0].split(' ADD COLUMN')[0];
    return table+'\n'+rows.map(row=>'  ADD COLUMN IF NOT EXISTS '+row.split(' ADD COLUMN ')[1].slice(0,-1)).join(',\n')+';\n';
  });
  return {name,sql,old};
}
const hash=sql=>createHash('sha256').update(sql).digest('hex');

test('only the five reviewed transitions pass on a matching schema, including Windows checkouts',async()=>{
  for(const stem of sources){
    const {name,sql,old}=pair(stem);
    for (const newline of ['\n','\r\n']){
      assert.equal(await matchesCampaignSchema(name,sql.replaceAll('\n',newline),hash(old.replaceAll('\n',newline)),q),true,name);
    }
    const denied=()=>assert.fail('unreviewed files must fail before a database query');
    assert.equal(await matchesCampaignSchema(name,sql+'-- changed',hash(old),denied),false);
    assert.equal(await matchesCampaignSchema(name,sql,hash(old+'-- changed'),denied),false);
    assert.equal(await matchesCampaignSchema('other.sql',sql,hash(old),denied),false);
    assert.equal(await matchesCampaignSchema(name,sql,hash(old),async()=>[]),false);
  }
});
test('a completed file cannot mask engine or column drift',async()=>{
  for(const stem of sources){
    const {name,sql,old}=pair(stem);
    const drift=async(...args)=>{
      const rows=await q(...args);
      rows[0].engine='MyISAM';
      for(const row of rows) if(row.columnName==='record_type') row.columnType='text';
      return rows;
    };
    assert.equal(await matchesCampaignSchema(name,sql,hash(old),drift),false,name);
  }
});
