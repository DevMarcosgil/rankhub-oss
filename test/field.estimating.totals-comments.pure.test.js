// Totals comments and click-to-edit overhead / profit. A blank percent is not a new number.
// An empty comment stays empty. Print comments is off until the switch is on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { mergeTotalsEdit, normalizeLayout, estimateTotals } from '../src/field/estimating-math.js';
import { estimatePdf } from '../src/field/estimate-pdf.js';
import { layoutFromForm } from '../src/field/estimating-form.js';

test('a new layout has an empty comment and the print switch off, and the default percents stay', () => {
  const lay = normalizeLayout({});
  assert.equal(lay.comments, '');
  assert.equal(lay.print_comments, false);
  assert.equal(lay.overhead_pct, 10);
  assert.equal(lay.profit_pct, 10);
});

test('a blank overhead or profit leaves the stored percent; a typed 0 is stored; comments do not change the other fields', () => {
  const start = normalizeLayout({ overhead_pct: 12, profit_pct: 8, taxes: [{ name: 'State', rate_pct: 6, on: { materials: true } }], comments: 'Keep me' });
  const blank = mergeTotalsEdit(start, { overhead_pct: '', profit_pct: '  ' });
  assert.equal(blank.overhead_pct, 12);
  assert.equal(blank.profit_pct, 8);
  assert.equal(blank.comments, 'Keep me');
  assert.equal(blank.taxes[0].name, 'State');
  const zero = mergeTotalsEdit(start, { overhead_pct: 0, profit_pct: '0' });
  assert.equal(zero.overhead_pct, 0);
  assert.equal(zero.profit_pct, 0);
  const note = mergeTotalsEdit(start, { comments: '', print_comments: true });
  assert.equal(note.comments, '');
  assert.equal(note.print_comments, true);
  assert.equal(note.overhead_pct, 12);
  const totals = estimateTotals([], note);
  assert.equal(totals.totals.overhead_cents, 0);
});

test('the layout form keeps a typed comment and the print switch, and a missing comment stays empty', () => {
  const on = layoutFromForm({ l_form: '1', l_comments: '  Storm note  ', l_print_comments: ['0', '1'], l_overhead: '4' });
  assert.equal(on.comments, 'Storm note');
  assert.equal(on.print_comments, true);
  assert.equal(on.overhead_pct, 4);
  const off = layoutFromForm({ l_form: '1', l_comments: '', l_print_comments: '0' });
  assert.equal(off.comments, '');
  assert.equal(off.print_comments, false);
});

test('the PDF includes the comment only when Print comments is on and the text is not empty', async () => {
  const doc = {
    estimate: { name: 'Hail', kind: 'structure', status: 'draft', layout: { comments: 'Call before noon', print_comments: false } },
    job: { job_code: 'J-1' },
    items: [],
    adjustments: [],
    totals: { materials_cents: 0, labor_cents: 0, equipment_cents: 0, market_cents: 0, subtotal_cents: 0, overhead_cents: 0, profit_cents: 0, op_on_taxes_cents: 0, taxes: [], tax_cents: 0, discount_before_tax_cents: 0, discount_after_tax_cents: 0, rcv_cents: 0, depreciation_cents: 0, recoverable_depreciation_cents: 0, acv_cents: 0, deductible_cents: 0, net_claim_cents: 0 },
  };
  const textOf = (buf) => {
    const s = buf.toString('latin1');
    const parts = [];
    const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let m;
    while ((m = re.exec(s))) {
      const raw = Buffer.from(m[1], 'latin1');
      try { parts.push(zlib.inflateSync(raw).toString('latin1')); } catch { parts.push(m[1]); }
    }
    return parts.join('\n').replace(/<([0-9A-Fa-f]+)>/g, (_, hex) => {
      let out = '';
      for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      return out;
    });
  };
  assert.equal(textOf(await estimatePdf(doc)).includes('Call before noon'), false);
  const on = textOf(await estimatePdf({ ...doc, estimate: { ...doc.estimate, layout: { comments: 'Call before noon', print_comments: true } } }));
  assert.equal(on.includes('Call before noon'), true);
  assert.equal(on.includes('Comments'), true);
  const empty = textOf(await estimatePdf({ ...doc, estimate: { ...doc.estimate, layout: { comments: '   ', print_comments: true } } }));
  assert.equal(empty.includes('Call before noon'), false);
  assert.equal(empty.includes('Comments'), false);
});
