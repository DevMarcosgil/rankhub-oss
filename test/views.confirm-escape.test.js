// A label a user typed must stay a string inside the inline confirm handler, never become script.
import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
test('JSON.stringify inside an EJS attribute survives a quote in the label', () => {
  const evil = "x');alert(1);//";
  const html = ejs.render(`<form onsubmit="return confirm(<%= JSON.stringify('Delete ' + v + '?') %>)">`, { v: evil });
  const attr = html.match(/onsubmit="([^"]*)"/)[1];
  const decoded = attr.replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const seen = [];
  new Function('confirm', decoded)((m) => { seen.push(m); return true; });
  assert.deepEqual(seen, [`Delete ${evil}?`]);
});
for (const f of ['views/tools/field-orders.ejs', 'views/tools/crm-payments-k.ejs']) {
  test(`${f}: no typed label is pasted straight into a confirm handler`, async () => {
    const { readFile } = await import('node:fs/promises');
    assert.doesNotMatch(await readFile(f, 'utf8'), /confirm\('[^']*<%=/);
  });
}
