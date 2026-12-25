// Starter Brain Report (launch-asset spec §3, Dec 22, 2026) — pure parts, no database:
// the view-doc assembled from a Brain snapshot, the sample-questions generator, the
// gaps page (partial ingest failures become report content), the empty-brain refusal,
// the read-class policy classification, and the Brain page button states.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from '@cantoo/pdf-lib';
import {
  buildStarterBrainDoc, starterBrainEmpty, sampleQuestions, gapsFor,
  STARTER_REPORT_DAILY_LIMIT, TRACKED_CTA,
} from '../src/harness/starter-brain-report.js';
import { docPdf } from '../src/engines/doc-pdf.js';
import { classifyCall } from '../src/harness/policy.js';
import { renderBrainPage } from '../src/ros/harness-brain-plugin.js';

const STATUS = {
  status: 'connected',
  documents: 12,
  chunks: 48,
  collections: { procedures: 3, manuals: 4, notes: 5 },
  pinned: [{ id: 1, title: 'Roof Repair Price Sheet 2026', collection: 'procedures' }],
  recent_changes: [{ id: 2, title: 'TPO Install Checklist', collection: 'procedures', version: 2, at: '2026-12-20T00:00:00Z' }],
  open_conflicts: 2,
  usage: { documents: 12, indexed_tokens: 5000, max_documents: 100, max_indexed_tokens: 100000, plan: 'harness' },
  sources: [{ id: 7, type: 'google_drive', name: 'Owner Drive', mode: 'snapshot', status: 'active', last_sync_at: null }],
};
const JOBS = [{
  id: 9, status: 'done', counts: { seen: 14, ingested: 12, skipped: 0, failed: 1, quarantined: 1 },
  errors: [{ external_id: 'legacy-scan.pdf', error: 'could not extract text' }],
}];
const BRAND = { name: 'Acme Roofing', color: '#123456' };

test('empty brain: no documents means no report — never a blank PDF', () => {
  const empty = { ...STATUS, status: 'empty', documents: 0, collections: {}, pinned: [], recent_changes: [] };
  assert.equal(starterBrainEmpty(empty), true);
  assert.equal(starterBrainEmpty(STATUS), false);
  assert.equal(buildStarterBrainDoc({ status: empty, brand: BRAND }), null);
  assert.equal(buildStarterBrainDoc({ status: null, brand: BRAND }), null);
});

test('the doc carries what the brain built: counts, collections, sources', () => {
  const doc = buildStarterBrainDoc({ status: STATUS, jobs: JOBS, brand: BRAND, generatedAt: new Date('2026-12-22T12:00:00Z') });
  assert.equal(doc.title, 'Your Starter Brain Report');
  assert.equal(doc.brand.name, 'Acme Roofing');
  const built = doc.sections.find((s) => /what your brain built/i.test(s.title));
  assert.ok(built, 'built section exists');
  const kpis = Object.fromEntries(built.kpis.map((k) => [k.label, k.value]));
  assert.equal(kpis.Documents, 12);
  assert.equal(kpis.Collections, 3);
  const collTable = built.tables.find((t) => /collection/i.test(t.title));
  assert.deepEqual(collTable.rows.map((r) => r.collection).sort(), ['manuals', 'notes', 'procedures']);
});

test('sample questions come from the actual brain contents', () => {
  const qs = sampleQuestions(STATUS);
  assert.ok(qs.length >= 3 && qs.length <= 6);
  assert.ok(qs.some((q) => q.includes('Roof Repair Price Sheet 2026')), 'a pinned document becomes a question');
  assert.ok(qs.some((q) => /procedure/i.test(q)), 'the procedures collection becomes a question');
  assert.deepEqual(sampleQuestions(STATUS), qs, 'deterministic');
  const doc = buildStarterBrainDoc({ status: STATUS, brand: BRAND });
  const answers = doc.sections.find((s) => /can already answer/i.test(s.title));
  assert.ok(answers.tables[0].rows.length >= 3);
});

test('gaps page: partial ingest failures and open conflicts are named, not hidden', () => {
  const gaps = gapsFor(STATUS, JOBS);
  assert.ok(gaps.some((g) => g.includes('legacy-scan.pdf')), 'the unreadable file is named');
  assert.ok(gaps.some((g) => /conflict/i.test(g)), 'open conflicts are a gap');
  const doc = buildStarterBrainDoc({ status: STATUS, jobs: JOBS, brand: BRAND });
  const gapSection = doc.sections.find((s) => /gap/i.test(s.title));
  assert.ok(gapSection.tables[0].rows.some((r) => String(r.gap).includes('legacy-scan.pdf')));
});

test('closing page: $37 terms and the tracked CTA from the launch spec', () => {
  const doc = buildStarterBrainDoc({ status: STATUS, brand: BRAND });
  const close = doc.sections[doc.sections.length - 1];
  const text = JSON.stringify(close);
  assert.match(text, /\$37/);
  assert.match(TRACKED_CTA, /utm_campaign=launch-2027/);
  assert.match(TRACKED_CTA, /utm_medium=onepager/);
  assert.match(TRACKED_CTA, /utm_content=starter-brain-report/);
  assert.ok(text.includes(TRACKED_CTA), 'the closing section carries the tracked link');
});

test('the built doc renders through the in-app doc-pdf engine', async () => {
  const doc = buildStarterBrainDoc({ status: STATUS, jobs: JOBS, brand: BRAND });
  const buf = await docPdf(doc);
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const pdf = await PDFDocument.load(buf);
  assert.match(pdf.getTitle(), /Starter Brain Report/);
});

test('policy: the report is read-class (Tier 0/1), explicitly NOT the Tier-3 snapshot-pdf treatment', () => {
  const c = classifyCall({ tool: 'harness/starter-brain-report', action: 'generate', run: true, args: {} });
  assert.ok(c.tier <= 1, `tier ${c.tier} must be read-class`);
  assert.equal(c.classified_by, 'starter-brain-report');
  assert.equal(STARTER_REPORT_DAILY_LIMIT, 10, 'per-workspace rate limit is 10/day per the spec');
});

test('brain page button: enabled with a brain, disabled with the reason when empty', () => {
  const on = renderBrainPage({ status: STATUS, projectId: 2, base: '/harness/brain', starterReport: { href: '/harness/brain/starter-report.pdf?project=2', empty: false } });
  assert.match(on, /Your Starter Brain Report/);
  assert.match(on, /starter-report\.pdf\?project=2/);
  const off = renderBrainPage({ status: STATUS, projectId: 2, base: '/harness/brain', starterReport: { href: '/x', empty: true } });
  assert.match(off, /disabled/);
  assert.match(off, /Add files to build your brain first/);
  const absent = renderBrainPage({ status: STATUS, projectId: 2, base: '/harness/brain' });
  assert.doesNotMatch(absent, /Starter Brain Report/, 'flag off: no button, byte-identical surface');
});
