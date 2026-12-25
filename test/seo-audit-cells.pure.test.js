// test/seo-audit-cells.pure.test.js - no database, no network. The Semrush furniture and SEO-toolkit cells in docs/GAP-AUDIT.md
// must match the source, so a stale "missing" cannot recur (2026-11-01: eight P1 $0 rows were still "missing" months after they
// shipped: Manage columns, bulk row actions, per-row actions, sub-tabs, verdict chips, ?d= deep links, Position changes, Topics).
//
// Rule: each audited row names one or more proofs (file + pattern). When every proof is in the source the row's status cell must
// start with "done"; when a proof is absent the cell must not say done. Either way the test names the row to update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(f, 'utf8');
const AUDIT = read('docs/GAP-AUDIT.md').split(/\r?\n/);

const APP = 'public/app.js'; const TABLES = 'views/partials/tables.ejs'; const SERVER = 'src/app.js'; const REG = 'src/tools/registry.js'; const DOM = 'src/tools/seo-domain.js';
// Row = the first cell of the audit row, exactly as written. Proofs = what the feature looks like in the source.
const ROWS = [
  { row: 'Trend chart 1M/6M/1Y/2Y/All', proofs: [[APP, /var rangeKey = 'rh\.range:'/], [DOM, /export function rangeStart\(range\)/], [DOM, /export function trendCharts\(/]] },
  { row: 'Manage columns', proofs: [[APP, /RH\.manageColumns = function/], [TABLES, /Manage columns/]] },
  { row: 'Add to keyword list · Send to Position Tracking', proofs: [[SERVER, /app\.post\('\/x\/keywords\/track'/], [SERVER, /app\.post\('\/x\/lists\/add'/], [REG, /table\.selectable = '<row key>'/]] },
  { row: 'Per-row actions (Generate brief, open SERP)', proofs: [[TABLES, /rowActions !== false/], [TABLES, /links to Keyword Overview/]] },
  { row: 'Sub-tabs inside a tool', proofs: [[REG, /tabs\?: \[\{ key, label, count\?, href\? \}\]/], [DOM, /const OR_TABS = \[\{ key: 'positions'/]] },
  { row: 'Verdict chips (one-line diagnosis)', proofs: [[REG, /verdict\?: \{ label, tone/], [DOM, /export function verdictFor\(/]] },
  { row: '`?d=domain` switches the project', proofs: [[SERVER, /if \(req\.query\.d\) \{/], ['src/routes/gaps1.js', /projects\/select/]] },
  { row: 'Organic Rankings · Position Changes', proofs: [[DOM, /if \(tab === 'changes'\) \{/], [DOM, /historical_serp_mode: 'lost'/]] },
  { row: 'Organic Rankings · Topics', proofs: [[DOM, /if \(tab === 'topics'\) \{/], [DOM, /clusterKeywords\(rows\)/]] },
  // SEO toolkit table, second pass (2026-11-01): eleven more rows were built and still said missing; the twelfth (trend) was built then.
  { row: 'Domain Overview · AI Search block', proofs: [[DOM, /extra: \{ ai/], ['views/tools/seo-domain-overview.ejs', /ai\.engines\.forEach/]] },
  { row: 'Domain Overview · trend chart', proofs: [[DOM, /export function trendCharts\(/], [DOM, /await upsertHistory\(wid, domain, loc, history\)/]] },
  { row: 'Domain Overview · Growth report', proofs: [[DOM, /if \(tab === 'growth'\) \{/]] },
  { row: 'Domain Overview · Compare by countries', proofs: [[DOM, /if \(tab === 'countries'\) \{/]] },
  { row: 'Organic Rankings · Competitors', proofs: [[DOM, /if \(tab === 'competitors'\) \{/], [DOM, /exclude_top_domains/]] },
  { row: 'Organic Rankings · Subdomains', proofs: [[DOM, /key: 'subdomains', label: 'Subdomains'/], [DOM, /pull\(dfs, E\.subdomains/]] },
  { row: 'Organic Rankings · trend', proofs: [[DOM, /key: 'trend', label: 'Trend'/], [DOM, /export function trendBucketRows\(/]] },
  { row: 'Top Pages · Traffic diff, Ref. domains, Top keyword + intent, LLM prompts', proofs: [[DOM, /async function previousPageEtv\(/], [DOM, /llmPrompts: /], [DOM, /topIntent: /], [DOM, /blBulkRefDomains: 'backlinks\/bulk_referring_domains\/live'/]] },
  { row: 'Top Pages · "Generate brief" row action', proofs: [[DOM, /label: 'Generate brief', href: `\/content\/brief-generator\?url=/]] },
  { row: 'Backlink Analytics · Network Graph verdict', proofs: [['src/tools/seo-links.js', /the network verdict \(G26\)/], ['src/tools/seo-links.js', /networkVerdict\(sample\)/]] },
  { row: 'Backlink Analytics · Backlinks / Anchors / Indexed Pages / Outbound Domains / Bulk Analysis tabs', proofs: [['src/tools/seo-links.js', /key: 'anchors', label: 'Anchors' \}, \{ key: 'pages', label: 'Indexed pages' \}, \{ key: 'outbound', label: 'Outbound domains' \}, \{ key: 'bulk', label: 'Bulk analysis' \}/]] },
  { row: 'Backlink Analytics · Compare up to 3', proofs: [['src/tools/seo-links.js', /\(input\.competitors \|\| \[\]\)\.map\(cleanDomain\)/]] },
];

const cells = (line) => line.split('|').slice(1, -1).map((c) => c.trim());
const findRow = (label) => AUDIT.find((l) => l.startsWith('| ') && cells(l)[0] === label);

test('every audited SEO row exists once in docs/GAP-AUDIT.md with a status cell', () => {
  for (const r of ROWS) {
    const hits = AUDIT.filter((l) => l.startsWith('| ') && cells(l)[0] === r.row);
    assert.equal(hits.length, 1, `${r.row}: expected one audit row, found ${hits.length}`);
    assert.ok(cells(hits[0])[3], `${r.row}: status cell is empty`);
  }
});

test('a row whose proofs are all in the source says done; a row with a missing proof does not', () => {
  for (const r of ROWS) {
    const missing = r.proofs.filter(([file, re]) => !re.test(read(file))).map(([file, re]) => `${file} ${re}`);
    const status = cells(findRow(r.row))[3].toLowerCase();
    if (!missing.length) assert.ok(status.startsWith('done'), `${r.row}: the source has all of it but the audit says "${status}": update docs/GAP-AUDIT.md`);
    else assert.ok(!status.startsWith('done'), `${r.row}: audit says done but the source lacks ${missing.join('; ')}`);
  }
});

test('a done row names where it lives (RankHub column is not "none" or a dash)', () => {
  for (const r of ROWS) {
    const c = cells(findRow(r.row));
    if (!c[3].toLowerCase().startsWith('done')) continue;
    assert.ok(c[2] && c[2] !== 'none' && c[2] !== '—' && c[2] !== '-', `${r.row}: done but the RankHub cell is "${c[2]}"`);
  }
});
