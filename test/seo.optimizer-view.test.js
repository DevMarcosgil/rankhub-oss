import { identity as tr } from '../src/i18n.js';
// SEO Optimizer view regression (Fix-it lane, 2026-11-30). The production bug: the SEO Optimizer
// tool shipped in PR #621 (2026-11-29) returning view:'optimizer', but views/tools/optimizer.ejs
// was never created, so the HTML page answered HTTP 500 "Failed to lookup view 'optimizer'" from
// the day it shipped. The JSON format answered fine (app.js returns the view model before view
// resolution), which is how a deploy verification could "see the optimizer load" while the page
// itself 500'd. Two pins: (1) EVERY tool view named by a literal `view:` in src/tools resolves to
// a real file — the whole missing-view class, not just this one; (2) the optimizer view renders
// the queue and, behind SEO_FIXIT, the Fix-it panel with before → after and the apply button.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('every literal tool view in src/tools has its views/tools/<view>.ejs file', () => {
  // `view:` is also a query-param name in a few tools (a tab or deep-link selector that ends up
  // in a URL, never resolved as a template). Those are listed here with their files; anything
  // else named view: in a tool file is a view model and its template must exist.
  const queryParamsNotViews = {
    'backlink-engine.js': ['outreach', 'notus'],
    'crm.js': ['list'],
    'field-jn105.js': ['day'],
    'field-roofr.js': ['design'], // backTo redirect query; the template is field-proposal-design below.
    'pm-photos.js': ['deliver'],
  };
  const missing = [];
  for (const f of readdirSync(`${root}src/tools`).filter((x) => x.endsWith('.js'))) {
    const src = readFileSync(`${root}src/tools/${f}`, 'utf8');
    for (const m of src.matchAll(/\bview:\s*'([a-z0-9][a-z0-9-]*)'/g)) {
      if ((queryParamsNotViews[f] || []).includes(m[1])) continue;
      if (!existsSync(`${root}views/tools/${m[1]}.ejs`)) missing.push(`${f} -> ${m[1]}.ejs`);
    }
  }
  assert.deepEqual(missing, [], 'a tool that names a view must ship the view file');
  const proposalSource = readFileSync(`${root}src/tools/field-roofr.js`, 'utf8');
  const proposalView = /\bvm\.view\s*=\s*'([^']+)'/.exec(proposalSource)?.[1];
  assert.equal(proposalView, 'field-proposal-design', 'design query selects the named proposal template');
  assert.ok(existsSync(`${root}views/tools/${proposalView}.ejs`), 'the selected proposal view must exist');
});

const locals = (vm) => ({
  tr,
  title: 'SEO Optimizer',
  auth: { user: { id: 1, role: 'owner' }, workspace: { id: 1, timezone: 'America/New_York' } },
  projects: [], project: { id: 2, name: 'Acme Roofing', domain: 'acmeroofing.example' },
  toolkit: { key: 'seo' }, section: {}, tool: { title: 'SEO Optimizer', slug: 'optimizer', inputs: [] },
  input: { domain: 'acmeroofing.example' }, vm, plan: {}, embed: false, query: {}, canShare: false,
  toolPath: (a, b) => `/${a}/${b}`, fmt: (v) => String(v), fmtLocal: (v) => String(v), plainPrices: (s) => s,
  icon: () => '', howTo: '/help',
});

const baseVm = {
  state: 'ok',
  kpis: [{ label: 'Actions queued', value: 1, sub: 'ranked by estimated gain' }],
  tables: [{
    title: 'Action queue — do these in order',
    columns: [{ key: 'rank', label: '#', align: 'right', kind: 'int' }, { key: 'title', label: 'Action' }, { key: 'fix', label: 'Fix (draft — approve before applying)' }],
    rows: [{ rank: 1, title: 'Rewrite the title/meta for /repair', fix: 'Draft title: Roof Repair in Richmond, KY | Acme Roofing' }],
  }],
  source: { name: 'Google Search Console (28 days, own property)', fetchedAt: new Date(), cost: 0 },
  computed: 'Test fixture.',
  extra: { fixit: null },
};

test('optimizer view renders the queue without a Fix-it panel when the flag is off', async () => {
  const html = await ejs.renderFile(`${root}views/tools/optimizer.ejs`, locals(baseVm));
  assert.match(html, /Action queue — do these in order/);
  assert.match(html, /Rewrite the title\/meta for \/repair/);
  assert.doesNotMatch(html, /Fix-it — apply fixes in WordPress/);
});

test('optimizer view renders the Fix-it panel: before → after, draft-only reason, apply button', async () => {
  const vm = {
    ...baseVm,
    extra: {
      fixit: {
        enabled: true, wpConnected: true,
        items: [
          { fp: 'a'.repeat(64), title: 'Rewrite the title/meta for /repair', channelLabel: 'WordPress — apply the title & meta to the page', state: 'proposed', stateLabel: 'proposed — not applied', before: ['Title: Repair'], after: ['Title: Roof Repair in Richmond, KY | Acme Roofing'], detail: null, draftOnlyReason: null, canApply: true },
          { fp: 'b'.repeat(64), title: '"roof repair" is split across 2 pages', channelLabel: 'Draft only', state: 'draft_only', stateLabel: 'draft only', before: [], after: ['Keep https://acmeroofing.example/repair as the page.'], detail: null, draftOnlyReason: 'Merging pages needs a redirect and a retitle decision per page inside WordPress; there is no safe automatic channel for it yet.', canApply: false },
          { fp: 'c'.repeat(64), title: 'Push "gutter guards" toward the top 3', channelLabel: 'WordPress — deliver as a draft post (never published from here)', state: 'applied_verified', stateLabel: 'done — verified on the live site', before: ['Nothing in WordPress for this fix yet.'], after: ['Target query: gutter guards'], detail: 'Delivered to WordPress as draft #55 and read back there (status: draft — nothing was published).', draftOnlyReason: null, canApply: false },
        ],
      },
    },
  };
  const html = await ejs.renderFile(`${root}views/tools/optimizer.ejs`, locals(vm));
  assert.match(html, /Fix-it — apply fixes in WordPress, verified by read-back/);
  assert.match(html, /Title: Repair/);
  assert.match(html, /Title: Roof Repair in Richmond, KY \| Acme Roofing/);
  assert.match(html, /Approve &amp; apply/);
  assert.match(html, /name="fp" value="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/);
  assert.match(html, /Draft only — Merging pages needs a redirect/);
  assert.match(html, /done — verified on the live site/);
  assert.match(html, /Delivered to WordPress as draft #55/);
});

test('optimizer view says plainly when WordPress is not connected', async () => {
  const vm = { ...baseVm, extra: { fixit: { enabled: true, wpConnected: false, items: [] } } };
  const html = await ejs.renderFile(`${root}views/tools/optimizer.ejs`, locals(vm));
  assert.match(html, /WordPress is not connected for this project/);
});
