// Your Starter Brain Report (launch-asset spec §3, Dec 22, 2026): a view-doc
// assembled from the Brain snapshot (the same brainStatus() shape src/harness/brief.js
// consumes) and rendered by the in-app engine src/engines/doc-pdf.js — NOT the
// AI My Pros Gambit pipeline. Pure: snapshot in, view-doc out; no database, no
// network. The routes (src/ros/harness-brain-plugin.js) own auth, the rate limit
// and the optional emailed copy.
//
// Policy: this is the owner generating a document from their OWN workspace's own
// data — read-class (Tier 1 in src/harness/policy.js), rate-limited per workspace
// (STARTER_REPORT_DAILY_LIMIT/day). It explicitly does NOT inherit the Tier-3
// treatment of the proposal snapshot-pdf action (a customer-facing money document).
//
// Failure rules: an empty brain yields NO document (null) — the button disables
// with the reason on it, never a blank PDF. Partial ingest failures do not block
// the report: they become its gaps page, naming the unreadable files.
import { fit } from '../engines/view-doc.js';
import { config } from '../config.js';

export const starterReportEnabled = () => !!config.starterBrainReport;
export const STARTER_REPORT_DAILY_LIMIT = 10; // per workspace per day (spec §3)
export const STARTER_REPORT_RATE_WINDOW_SECONDS = 24 * 60 * 60;
export const EMPTY_BRAIN_REASON = 'Add files to build your brain first';

// The closing page's tracked CTA (launch spec §5 UTM convention: one CTA,
// utm_source/medium/campaign/content).
export const TRACKED_CTA = `${String(config.appUrl || '').replace(/\/$/, '')}/signup?utm_source=website&utm_medium=onepager&utm_campaign=launch-2027&utm_content=starter-brain-report`;

// The product description carried on the closing page (launch spec §3: the
// 10/50/200-word descriptions; the short and medium forms fit a report page).
export const DESCRIPTION_SHORT = 'Turn your files into your own brain: your documents become a searchable company brain your AI answers from.';
export const DESCRIPTION_MEDIUM = 'Drop in the files your business already runs on — price sheets, checklists, manuals, notes — and the harness builds them into your own brain: structured, searchable, and cited. Ask a question and the answer comes from your files, with the source named. Your data stays yours, your AI works from your knowledge instead of guessing, and every answer can be traced back to the document it came from.';

export function starterBrainEmpty(status) {
  if (!status) return true;
  const docs = Number(status.documents ?? status.usage?.documents ?? 0);
  return !(docs > 0);
}

// Sample questions generated from the ACTUAL brain contents: pinned (authoritative)
// documents first, then recent documents, then the collections that exist. No
// invented topics — a question is only offered when the brain holds its subject.
export function sampleQuestions(status, limit = 6) {
  const out = [];
  const push = (q) => { if (q && !out.includes(q) && out.length < limit) out.push(q); };
  for (const p of status?.pinned || []) push(`What does "${p.title}" say — and where does it say it?`);
  for (const r of status?.recent_changes || []) push(`What is the latest version of "${r.title}", and what changed?`);
  const cols = Object.keys(status?.collections || {});
  if (cols.includes('procedures')) push('What is our step-by-step procedure, according to the procedures the brain holds?');
  if (cols.includes('manuals')) push('What do our manuals say about the equipment or materials we use?');
  for (const c of cols) {
    if (['procedures', 'manuals'].includes(c)) continue;
    push(`What do we know in the "${c}" collection?`);
  }
  if (Number(status?.open_conflicts || 0) > 0) push('Where do our own documents disagree with each other?');
  push('What are the most recent documents added to the brain?');
  return out;
}

// The gaps page: what the brain could NOT do yet. Partial ingest failures land
// here by file name (the ingest jobs' error records), quarantined files are
// counted, open conflicts and missing coverage are named. An empty gaps list is
// stated plainly, never padded.
export function gapsFor(status, jobs = []) {
  const gaps = [];
  for (const j of jobs || []) {
    for (const e of j?.errors || []) gaps.push(`Could not read "${e.external_id || 'a file'}" during ingest #${j.id}${e.error ? ` (${e.error})` : ''} — re-upload it or convert it to text, PDF or Markdown.`);
    const failed = Number(j?.counts?.failed || 0);
    if (failed > 0 && !(j?.errors || []).length) gaps.push(`${failed} file(s) failed during ingest #${j.id} and are not in the brain yet.`);
    const quarantined = Number(j?.counts?.quarantined || 0);
    if (quarantined > 0) gaps.push(`${quarantined} file(s) were quarantined in ingest #${j.id} because they looked like credentials — credentials are never indexed.`);
  }
  const conflicts = Number(status?.open_conflicts || 0);
  if (conflicts > 0) gaps.push(`${conflicts} knowledge conflict(s) are open — pin the authoritative document on the Brain screen and the other copy is superseded.`);
  const cols = Object.keys(status?.collections || {});
  if (!cols.includes('procedures')) gaps.push('No procedures (SOPs) found yet — add your step-by-step checklists and the brain can answer "how do we do this?" questions.');
  if (!(status?.pinned || []).length) gaps.push('No document is pinned as authoritative yet — pin your price sheet or master document so it outranks older copies.');
  if (!(status?.sources || []).length) gaps.push('No source is connected — connect a source and the brain keeps growing instead of staying a one-time snapshot.');
  return gaps;
}

const section = (crumb, title, kpis = [], tables = [], computed = '') => ({
  crumb, title, state: '', message: '', kpis, charts: [], tables, imageGroups: [], source: null, computed,
});
const table = (title, columns, rows, note = '') => ({ title, columns, rows, total: rows.length, note });

// Assemble the view-doc. Returns null for an empty brain (the caller disables
// the button / refuses the download — never a blank PDF).
export function buildStarterBrainDoc({ status, jobs = [], brand = null, generatedAt = new Date() } = {}) {
  if (starterBrainEmpty(status)) return null;
  const collections = status.collections || {};
  const collNames = Object.keys(collections);
  const gaps = gapsFor(status, jobs);
  const questions = sampleQuestions(status);
  const doc = {
    v: 1,
    title: 'Your Starter Brain Report',
    subtitle: 'What the brain built from your files — and what it can already answer.',
    brand: brand || null,
    generatedAt: generatedAt instanceof Date ? generatedAt.toISOString() : String(generatedAt),
    period: '',
    sections: [
      section('Your brain', 'What your brain built', [
        { label: 'Documents', value: Number(status.documents || 0), sub: 'files indexed' },
        { label: 'Collections', value: collNames.length, sub: collNames.join(', ').slice(0, 60) },
        { label: 'Indexed chunks', value: Number(status.chunks || 0), sub: 'searchable passages' },
        { label: 'Indexed tokens', value: Number(status.usage?.indexed_tokens || 0), sub: 'of your own words' },
      ], [
        table('Collections', [{ key: 'collection', label: 'Collection' }, { key: 'documents', label: 'Documents', align: 'right' }],
          collNames.sort().map((c) => ({ collection: c, documents: collections[c] }))),
        table('Connected sources', [{ key: 'source', label: 'Source' }, { key: 'state', label: 'State' }],
          (status.sources || []).map((s) => ({ source: s.name || s.type, state: `${s.status} · ${s.mode}` })),
          (status.sources || []).length ? '' : 'No sources connected yet.'),
        table('Pinned as authoritative', [{ key: 'document', label: 'Document' }, { key: 'collection', label: 'Collection' }],
          (status.pinned || []).map((p) => ({ document: p.title, collection: p.collection || '' })),
          (status.pinned || []).length ? '' : 'Nothing pinned yet — see the gaps page.'),
      ], 'Counts come from the live Brain snapshot of this workspace — the same snapshot the harness brief reads.'),
      section('Your brain', 'What it can already answer', [], [
        table('Sample questions — try them in the harness chat', [{ key: 'question', label: 'Question' }],
          questions.map((q) => ({ question: q }))),
      ], 'Every question above is generated from documents this brain actually holds; answers cite the source document.'),
      section('Your brain', 'The gaps it found', [], [
        table('Gaps', [{ key: 'gap', label: 'Gap' }], gaps.map((g) => ({ gap: g })),
          gaps.length ? '' : 'No gaps found — the brain read everything it was given.'),
      ], gaps.length ? 'A gap is a file the brain could not read or a topic it does not cover yet — adding the file closes it.' : ''),
      section('Keep going', 'Your brain, from here', [], [
        table('The offer', [{ key: 'item', label: '' }, { key: 'detail', label: 'Detail' }], [
          { item: 'In one line', detail: DESCRIPTION_SHORT },
          { item: 'What it is', detail: DESCRIPTION_MEDIUM },
          { item: 'Terms', detail: '$37 per month for the hosted harness — your files become your own brain, with Polymath + Zettle built in. Billing is on the website only; cancel any time, effective at the end of the paid month.' },
          { item: 'Start', detail: TRACKED_CTA },
        ]),
      ]),
    ],
  };
  return fit(doc);
}
