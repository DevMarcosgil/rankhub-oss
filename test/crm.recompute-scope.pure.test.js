import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recompute } from '../src/crm/payments.js';

test('recompute scopes every normal and optional line write to its workspace and document', async () => {
 const writes=[];
 const doc={id:17,workspace_id:4,discount_cents:0,tax_rate_bp:0};
 const db={all:async()=>[
  {id:1,quantity_milli:1000,unit_price_cents:10000,taxable:0},
  {id:2,quantity_milli:1000,unit_price_cents:2000,taxable:0,is_optional:1,optional_selected:0}
 ],run:async(sql,args)=>{writes.push({sql,args});}};
 const result=await recompute(db,doc);
 assert.equal(result.total,10000n);
 const lines=writes.filter(w=>w.sql.startsWith('UPDATE crm_document_lines'));
 assert.equal(lines.length,2);
 for(const w of lines){
  assert.match(w.sql,/WHERE id=\? AND workspace_id=\? AND document_id=\?/);
  assert.deepEqual(w.args.slice(-2),[4,17]);
 }
});
