// Classic mobile fix batch (2026-12-20): phone-width defects from the signed-in
// mobile audit at ~540px (Project 2). Five defects + the scrolling-strip
// affordance, each pinned by a stylesheet/markup contract that FAILS on the
// pre-fix tree by construction:
//   1. Topbar: app-switcher button and the account cluster (theme button with
//      its "Light" label, language switcher, 44px search/bell, avatar) collide
//      ("HomLight") — the switcher cap was min(40vw, 20ch) and .account had
//      gap: 0, so the controls painted into each other.
//   2. Feedback pill: fixed bottom pill (pinned with !important in
//      ux-55yo-fixes.css) covers content mid-scroll on every page.
//   3. Wide tables (Jobs list grid, Payments documents, Payments invoice list)
//      keep desktop columns off-screen instead of stacking like the Overview
//      Businesses table (.table-scroll + .stack-m + td[data-label]).
//   4. Overview "Waiting on you" rows: the text div cannot shrink (no
//      min-width: 0) and the Decide/Open button can, so the label wraps
//      letter-by-letter and the title clips mid-word at the button edge.
//   5. Grow hub directory: the note column is cut at the panel's right edge.
//   6. Scrolling strips (board status tabs, job stepper, CRM tabs, kanban)
//      clip the next item mid-label with no scroll affordance.
// Pure: reads stylesheets and views only.
//   node --test test/ui.classic-mobile-fixes.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const unified = read('public/classic-unified.css');
const polish = read('public/classic-polish.css');
const jobCss = read('public/classic-job-redesign.css');
const board = read('views/tools/field-board.ejs');
const payments = read('views/tools/crm-payments.ejs');
const paymentsK = read('views/tools/crm-payments-k.ejs');
const growHub = read('views/tools/grow-hub.ejs');

// Every @media block whose prelude mentions the query (e.g. 'max-width: 768px'),
// brace-matched so nested rules stay inside.
function mediaBlocks(css, query) {
  const blocks = [];
  let i = 0;
  for (;;) {
    const idx = css.indexOf('@media', i);
    if (idx < 0) break;
    const open = css.indexOf('{', idx);
    if (open < 0) break;
    const prelude = css.slice(idx, open);
    let depth = 0;
    let j = open;
    for (; j < css.length; j++) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') { depth--; if (depth === 0) break; }
    }
    if (prelude.includes(query)) blocks.push(css.slice(open + 1, j));
    i = j + 1;
  }
  return blocks;
}

// First rule whose selector matches the given regex source, or ''.
function ruleIn(text, selectorRe) {
  const m = text.match(new RegExp(selectorRe + '\\s*\\{[^}]*\\}'));
  return m ? m[0] : '';
}

const phone768 = mediaBlocks(unified, 'max-width: 768px');
const topbarBlock = phone768.filter((b) => b.includes('.app-menu-btn')).join('\n');
const phoneAll = phone768.join('\n');

test('defect 1: account cluster has a real gap at phone width (not gap: 0)', () => {
  const account = ruleIn(topbarBlock, 'body\\.classic-unified \\.topbar \\.account');
  assert.ok(account, 'phone layer keeps a .topbar .account rule');
  assert.ok(!/gap:\s*0\s*;/.test(account), 'account gap must not be 0 (controls painted into each other)');
  assert.match(account, /gap:\s*[1-9]\d*px/, 'account cluster gets a positive gap');
});

test('defect 1: app-menu button cap is harder than min(40vw, 20ch)', () => {
  const btn = ruleIn(topbarBlock, 'body\\.classic-unified \\.topbar \\.app-menu-btn');
  assert.ok(btn, 'phone layer keeps an .app-menu-btn rule');
  assert.ok(!/40vw/.test(btn), 'the old min(40vw, 20ch) cap crushed the account cluster');
  assert.match(btn, /max-width:\s*min\(3[02]vw,\s*1[68]ch\)/, 'switcher button capped near 30vw / 18ch');
});

test('defect 1: theme button is a fixed-size control that never shrinks', () => {
  const theme = ruleIn(topbarBlock, 'body\\.classic-unified \\.topbar \\.account \\.rh-theme-btn');
  assert.ok(theme, 'phone layer sizes the theme button explicitly');
  assert.match(theme, /flex:\s*0 0 auto|flex-shrink:\s*0/, 'theme button must not be the element that absorbs the squeeze');
  assert.match(theme, /height:\s*44px/, 'theme button is a 44px touch target');
});

test('defect 1: language switcher yields at very small widths (stays in the account menu)', () => {
  const small = mediaBlocks(unified, 'max-width: 560px').join('\n');
  assert.ok(small, 'classic-unified gains a <=560px block');
  const lang = ruleIn(small, 'body\\.classic-unified \\.topbar \\.account > \\.lang-switcher');
  assert.ok(lang, 'the <=560px block addresses the topbar language switcher');
  assert.match(lang, /display:\s*none/, 'two text language buttons cannot share a 390px topbar with five other controls');
});

test('defect 2: feedback pill becomes a vertical edge tab at phone width', () => {
  const blocks = mediaBlocks(polish, 'max-width: 768px').join('\n');
  assert.ok(blocks, 'classic-polish gains a phone layer');
  const pill = ruleIn(blocks, 'body\\.classic-unified[^,{]*\\.w16-fb-open');
  assert.ok(pill, 'the phone layer restyles the Classic feedback control');
  assert.match(pill, /writing-mode:\s*vertical-rl/, 'pill collapses to a slim vertical tab');
  assert.match(pill, /right:\s*(0|max\(0px)/, 'tab docks to the right screen edge');
  assert.match(pill, /top:\s*50%/, 'tab sits mid-edge, clear of the bottom tab bar and the New job FAB');
});

test('defect 3a: jobs list grid stacks with labelled rows on phones', () => {
  assert.match(board, /<div class="table-wrap table-scroll"><table class="data field-list-grid stack-m">/,
    'list grid uses the Businesses pattern: .table-scroll wrapper + .stack-m table');
  assert.match(board, /data-label="<%= x\.list_grid\.head\[i\]/,
    'each grid cell carries its column label for the stacked layout');
  assert.match(board, /data-label="<%= bt\('Actions'\) %>"/, 'the actions cell is labelled too');
});

test('defect 3b: payments documents table (invoices/estimates/credits) stacks', () => {
  assert.match(payments, /<div class="table-wrap table-scroll"><table class="data stack-m">/,
    'documents table uses the Businesses pattern');
  assert.match(payments, /data-label="<%= tr\('Status'\) %>"/, 'status cell labelled');
  assert.match(payments, /data-label="<%= tr\('Total'\) %>"/, 'total cell labelled');
});

test('defect 3c: payments invoice list (lane K) stacks', () => {
  assert.match(paymentsK, /<div class="table-wrap table-scroll"><table class="data stack-m">/,
    'invoice list uses the Businesses pattern');
  assert.match(paymentsK, /data-label="<%= tr\('Balance due'\) %>"/, 'balance cell labelled');
  assert.match(paymentsK, /data-label="<%= tr\('Invoice'\) %>"/, 'invoice cell labelled');
});

test('defect 4: overview waiting/attention rows cannot squeeze their action button', () => {
  const text = ruleIn(phoneAll, '\\.classic-overview-list li > div');
  assert.ok(text, 'phone layer addresses the overview list text cell');
  assert.match(text, /min-width:\s*0/, 'text cell may shrink so the title wraps at word boundaries');
  const action = ruleIn(phoneAll, '\\.classic-overview-list li > :is\\(a\\.btn, a\\.btn-ghost\\)');
  assert.ok(action, 'phone layer addresses the overview list action link');
  assert.match(action, /flex:\s*0 0 auto|flex-shrink:\s*0/, 'action button never absorbs the squeeze');
  assert.match(action, /white-space:\s*nowrap/, 'Decide/Open labels never wrap letter-by-letter');
});

test('defect 5: grow hub directory wraps the note under the link on phones', () => {
  assert.match(growHub, /class="panel grow-dir-panel"/, 'grow hub panels carry the directory hook class');
  assert.match(phoneAll, /\.grow-dir-panel > table[^{]*\{[^}]*display:\s*block/,
    'phone layer turns the directory table into stacked blocks');
});

test('defect 6: scrolling strips get a fade affordance, never a hard mid-label clip', () => {
  assert.match(phoneAll, /\.m-status-tabs[^{]*\{[^}]*mask-image/, 'board status tabs fade at the scroll edge');
  assert.match(phoneAll, /\.crm-tabs[^{]*\{[^}]*mask-image/, 'CRM/payments tab strip fades at the scroll edge');
  assert.match(phoneAll, /\.kanban\s*\{[^}]*mask-image/, 'kanban fades at the scroll edge');
  const jobPhone = mediaBlocks(jobCss, 'max-width: 760px').join('\n');
  assert.match(jobPhone, /\.cj-stepper\s*\{[^}]*mask-image/, 'job workflow stepper fades at the scroll edge');
});
