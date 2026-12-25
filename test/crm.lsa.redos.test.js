// test/crm.lsa.redos.test.js: the LSA parser runs on untrusted email and on a 900 KB paste in the shared web process,
// so every input shape must parse in linear time (review of #145: 100 KB of spaces after "-a" took 17 s, 900 KB about
// 20 minutes, blocking every workspace). Each shape below is the full 900 KB the import page accepts. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseImportInput, parseLsaEmail, plainOf } from '../src/crm/lsa-parse.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lsa');
const fx = (name) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const KB900 = 900 * 1024;
const fill = (head, unit, tail = '') => head + unit.repeat(Math.floor((KB900 - head.length - tail.length) / unit.length)) + tail;
const BUDGET_MS = 3000; // linear code does each in well under 300 ms; the old patterns took 10 s to 20 min

const MAST = 'Local Services By Google\n';
const SHAPES = {
  'label line of spaces': () => parseImportInput(fill(`${MAST}-a`, ' ', 'b\n')),
  'trailing spaces and tabs, no newline': () => parseImportInput(fill(`${MAST}a`, ' \t', 'x\n')),
  'message of spaces': () => parseImportInput(fill(`${MAST}sent you a new request\n- Name\nx\n- Message\na`, ' ', 'x\n')),
  'location of commas': () => parseImportInput(fill(`${MAST}sent you a new request\n- Name\nx\n- Location\na`, ', ', 'x\n')),
  'many "sent you a message" lines, no footer': () => parseImportInput(fill(MAST, 'a sent you a message\n')),
  'many "<http://" without ">"': () => plainOf({ text: fill('', '<http://') }),
  'html of "<"': () => plainOf({ html: fill('', '<') }),
  'html of unclosed <script>': () => plainOf({ html: fill('', '<script>') }),
  'html of unclosed <style> and <script>': () => plainOf({ html: fill('', '<style><script>') }),
  'email of dots': () => parseImportInput(fill(`${MAST}sent you a new request\n- Email\na@`, '.', ' \n')),
};

for (const [name, run] of Object.entries(SHAPES)) {
  test(`linear time: ${name} (900 KB)`, () => {
    const t0 = performance.now();
    run();
    const ms = performance.now() - t0;
    assert.ok(ms < BUDGET_MS, `${name} took ${Math.round(ms)} ms`);
  });
}

test('the linear rewrite still reads the fixtures the same way', () => {
  const reply = parseLsaEmail(fx('message-reply.json'));
  assert.equal(reply.kind, 'message_reply');
  assert.equal(reply.parent_lead_id, 'awx-5550002222');
  assert.equal(reply.message, 'Is this still available');
  const req = parseLsaEmail(fx('message-request.json'));
  assert.equal(req.kind, 'message');
  assert.ok(req.message && !/\n/.test(req.message), 'message joined onto one line');
  const book = parseLsaEmail(fx('booking-assumed.json'));
  assert.equal(book.city, 'Richmond, KY');
  assert.equal(book.zip, '40475');
  assert.equal(book.email, 'casey.example@rankhub-fixtures.com');
  assert.equal(book.message, 'Small leak by the chimney');
  // HTML bodies: script/style dropped, tags stripped, tracking links removed.
  assert.equal(plainOf({ html: '<style>p{}</style><p>Hello <b>there</b></p><script>x()</script><https://c.gle/abc>done' }), 'Hello  there\n  done');
  assert.equal(plainOf({ text: 'a  \t\nb\n\n\n\nc  ' }), 'a\nb\n\nc');
});
