// Website Builder WB-2 — pure tests: template kits, the renderer, the
// structured edit ops and the Agentic chat interpreter (incl. guardrails).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.WEBSITE_BUILDER = '1';
const { TEMPLATES, getTemplate, snapshotFromTemplate } = await import('../src/webbuilder/templates.js');
const { renderPage, renderSite, cssFor } = await import('../src/webbuilder/render.js');
const { applyOps, chatEdit, shade } = await import('../src/webbuilder/edit.js');

test('catalog: exactly the 4 WB-2 templates, each a multi-page kit (except the one-pager)', () => {
  assert.deepEqual(TEMPLATES.map((t) => t.slug), ['summit-lead', 'trade-pro', 'clean-local', 'one-page-link']);
  for (const t of TEMPLATES) {
    assert.ok(t.tokens.primary && t.tokens.accent && t.tokens.bg, `${t.slug} carries design tokens`);
    assert.ok(t.pages.length >= 1);
    assert.ok(t.pages[0].sections.some((s) => s.type === 'hero'), `${t.slug} home opens with a hero`);
    assert.ok(t.pages.some((p) => p.sections.some((s) => s.type === 'contact' && s.props.form)), `${t.slug} has a lead form page/section`);
  }
  assert.ok(getTemplate('trade-pro').pages.length >= 4, 'Trade Pro is a full site kit');
  assert.equal(getTemplate('one-page-link').pages.length, 1, 'One-Page Link is a single page by design');
  assert.equal(getTemplate('nope'), null);
});

test('snapshot: deep copy — editing a site never mutates the template', () => {
  const a = snapshotFromTemplate(getTemplate('summit-lead'), { businessName: 'Acme Roofing' });
  a.pages[0].sections[0].props.heading = 'Changed';
  const b = snapshotFromTemplate(getTemplate('summit-lead'), {});
  assert.notEqual(b.pages[0].sections[0].props.heading, 'Changed');
  assert.equal(a.businessName, 'Acme Roofing');
});

test('render: tokens become CSS variables, copy is escaped, form + honeypot present', () => {
  const snap = snapshotFromTemplate(getTemplate('clean-local'), { businessName: 'Bob & Sons <Plumbing>' });
  const html = renderPage(snap, 'home', { base: '/site/bob-sons' });
  assert.match(html, /--rh-primary:#0f5e6b/);
  assert.match(html, /Bob &amp; Sons &lt;Plumbing&gt;/);
  assert.match(html, /action="\/site\/bob-sons\/lead"/);
  assert.match(html, /name="company_website"/, 'honeypot field rides every lead form');
  assert.ok(html.length < 120 * 1024, 'published page stays under the 120KB budget');
  const all = renderSite(snap, { base: '/site/bob-sons' });
  assert.deepEqual(Object.keys(all).sort(), snap.pages.map((p) => p.slug).sort());
  assert.match(cssFor({ primary: '#123456' }), /--rh-primary:#123456/);
});

test('render: testimonials never fabricate — empty items render no review text', () => {
  const snap = snapshotFromTemplate(getTemplate('summit-lead'), {});
  const html = renderPage(snap, 'reviews', { base: '/site/x' });
  assert.match(html, /Reviews from real customers will appear here/);
  assert.ok(!/★★★★★/.test(html), 'no fake star ratings without real reviews');
});

test('ops: set_token / set_text / add / move / remove round-trip', () => {
  const snap = snapshotFromTemplate(getTemplate('summit-lead'), {});
  const before = snap.tokens.primary;
  const { snapshot: out, summaries } = applyOps(snap, [
    { op: 'set_token', key: 'primary', value: '#123456' },
    { op: 'set_text', section_type: 'hero', field: 'heading', value: 'New headline' },
    { op: 'add_section', section_type: 'faq' },
    { op: 'move_section', section_type: 'contact', position: 'top' },
  ]);
  assert.equal(out.tokens.primary, '#123456');
  assert.equal(snap.tokens.primary, before, 'input snapshot untouched (pure)');
  assert.equal(out.pages[0].sections[0].props.heading, 'New headline');
  assert.ok(summaries.length >= 4);
  const faqCount = out.pages[0].sections.filter((s) => s.type === 'faq').length;
  const { snapshot: out2 } = applyOps(out, [{ op: 'remove_section', section_type: 'faq' }]);
  assert.equal(out2.pages[0].sections.filter((s) => s.type === 'faq').length, faqCount - 1, 'remove_section drops exactly one matching section');
  assert.throws(() => applyOps(snap, [{ op: 'set_token', key: 'evil', value: 'x' }]), /Unknown style token/);
});

test('shade: darkens and lightens hex colors', () => {
  assert.equal(shade('#000000', 10), '#1a1a1a');
  assert.equal(shade('#ffffff', -10), '#e6e6e6');
  assert.equal(shade('nope', 5), 'nope');
});

test('chat: darker / color / headline / add-section / form edits produce ops', () => {
  const snap = snapshotFromTemplate(getTemplate('summit-lead'), {});
  const darker = chatEdit(snap, 'make the hero darker');
  assert.equal(darker.intent, 'edit');
  assert.equal(darker.ops[0].op, 'set_token');
  assert.notEqual(darker.ops[0].value, snap.tokens.primary);
  const navy = chatEdit(snap, 'make it navy');
  assert.equal(navy.ops[0].value, '#0b1f3a');
  const head = chatEdit(snap, 'change the headline to Roof repair in Lexington, done right');
  assert.equal(head.ops[0].field, 'heading');
  assert.match(head.ops[0].value, /Lexington/);
  const add = chatEdit(snap, 'add a services section');
  assert.equal(add.ops[0].op, 'add_section');
  const form = chatEdit(snap, 'add the estimate form');
  assert.equal(form.ops[0].section_type, 'contact');
});

test('chat: undo/redo intents, destructive confirm, unknown asks honestly', () => {
  const snap = snapshotFromTemplate(getTemplate('summit-lead'), {});
  assert.equal(chatEdit(snap, 'undo that').intent, 'undo');
  assert.equal(chatEdit(snap, 'redo').intent, 'redo');
  const del = chatEdit(snap, 'delete the contact page');
  assert.equal(del.needsConfirm, true);
  assert.equal(del.ops.length, 0);
  const unk = chatEdit(snap, 'make it pop with more synergy');
  assert.equal(unk.intent, 'none');
  assert.match(unk.reply, /never invent prices/);
});

test('chat guardrail: "add my reviews" invents nothing without real reviews', () => {
  const snap = snapshotFromTemplate(getTemplate('trade-pro'), {});
  const none = chatEdit(snap, 'add my reviews');
  assert.equal(none.ops.length, 0);
  assert.match(none.reply, /won't make any up/);
  const real = chatEdit(snap, 'add my reviews', { reviews: [{ title: 'Dawn C.', text: 'Fixed our leak in a day.' }] });
  assert.equal(real.ops[0].op, 'add_section');
  assert.equal(real.ops[0].props.items[0].text, 'Fixed our leak in a day.');
});
