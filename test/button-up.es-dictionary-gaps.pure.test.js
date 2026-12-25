// Button-up Class E (§6-E): pure Spanish dictionary gaps across the 9 wrapped
// Classic job/workflow templates and the 4 missing CRM/toolkit nav labels.
process.env.I18N_ES = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { missingFor } = await import('../src/i18n.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLASSIC_9 = [
  'views/tools/field-job.ejs',
  'views/partials/field-job-workflow.ejs',
  'views/tools/field-workflows.ejs',
  'views/tools/crm-workflow-map.ejs',
  'views/tools/field-job-budget.ejs',
  'views/tools/field-job-documents.ejs',
  'views/tools/field-job-files.ejs',
  'views/tools/field-job-forms.ejs',
  'views/tools/field-job-insurance.ejs',
];
const TR_RE = /(?:\btr|\bbt|\bcjT)\(\s*'((?:[^'\\]|\\.)*)'/g;
const unesc = (s) => s.replace(/\\'/g, "'").replace(/\\\\/g, '\\').replace(/\\n/g, '\n');

test('all 9 Classic job/workflow templates have zero missing ES dictionary entries', () => {
  const missing = [];
  for (const rel of CLASSIC_9) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const keys = new Set();
    TR_RE.lastIndex = 0;
    let m;
    while ((m = TR_RE.exec(src))) keys.add(unesc(m[1]));
    for (const k of missingFor('es', [...keys])) missing.push(`${rel}: ${k}`);
  }
  assert.deepEqual(missing, []);
});

test('CRM and toolkit nav words flagged by i18n.pure have Spanish entries', () => {
  assert.deepEqual(missingFor('es', ['Email settings', 'Google LSA leads', 'Office', 'Grow']), []);
});
