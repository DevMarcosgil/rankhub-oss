import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {PDFDocument} from '@cantoo/pdf-lib';
import {parseInvoice} from '../src/pm/vendors-parse.js';

test('extracts a labeled dollar invoice with a due date, ignoring subtotal and tax',async()=>{
  const d=await parseInvoice({text:'Vendor: Jasper\nInvoice # J-147\nInvoice date: 1/20/2026\nDue date: 2026-02-19\nSubtotal $1,200\nTax $1.23\nTotal: USD $1,201.23\nAmount due $1201.23'});
  assert.deepEqual([d.vendor,d.number,d.date,d.due,d.amount],['Jasper','J-147','2026-01-20','2026-02-19','1201.23']);
  assert.match(d.hash,/^[a-f0-9]{64}$/);
});
test('does not silently guess inconsistent values or import a paid, foreign or malformed document',async()=>{
  const d=await parseInvoice({text:'Invoice no. X1\nInvoice # X2\nDate 2026-02-30\nTotal $100.00\nBalance Due $60.00'});
  assert.deepEqual([d.number,d.date,d.amount],['','','']);
  for(const input of [{text:'Credit memo\nTotal 30'},{text:'Paid in full\nInvoice # A'},{text:'Invoice # A\nTotal EUR 100.00'},
    {text:'Invoice # A\nBalance due 0.00'},{text:'a'.repeat(30000)},{kind:'pdf',document:'eHl6'},{kind:'png',document:'eHl6'},
    {text:'Total $5',document:'eHl6'},{text:['Total $1']},{text:'hello'}]){
    await assert.rejects(parseInvoice(input),err=>err.crm&&[400,422].includes(err.statusCode));
  }
});
test('local searchable PDF import', {skip:!['prlimit','pdftotext'].every(file=>existsSync('/usr/bin/'+file))},async()=>{
  const pdf=await PDFDocument.create();
  pdf.addPage().drawText('Invoice number: PL-633\nDate: 2026-01-10\nAmount due: $100.03',{x:24,y:700});
  const d=await parseInvoice({kind:'pdf',document:Buffer.from(await pdf.save()).toString('base64')});
  assert.equal(d.amount,'100.03');
  assert.equal(d.number,'PL-633');
});
test('two-column office invoices retain fields and ambiguous or negative amounts stay out',async()=>{
  const d=await parseInvoice({text:'Jasper         Invoice # 2234\nInvoice Date: 1/1/2026       Due date: 1/30/2026\nTotal       409.21'});
  assert.deepEqual([d.number,d.date,d.due,d.amount],['2234','2026-01-01','2026-01-30','409.21']);
  for(const total of ['-$2.00','($2.00)','$-2.00']){
    await assert.rejects(parseInvoice({text:'Invoice # 212\nTotal: '+total}),e=>e.statusCode===422);
  }
});
