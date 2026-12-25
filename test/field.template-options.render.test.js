// test/field.template-options.render.test.js — Roofr L2 RX-w3-29 / RX-w3-30 / RX-w3-32 / RX-w3-33, no database: the template editor
// markup (views/tools/field-templates.ejs and views/partials/field-template-options.ejs), the routes and the autosave rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import { identity } from '../src/i18n.js';

const view = fs.readFileSync('views/tools/field-templates.ejs', 'utf8');
const partial = fs.readFileSync('views/partials/field-template-options.ejs', 'utf8');
const routes = fs.readFileSync('src/routes/proposals.js', 'utf8');
const tool = fs.readFileSync('src/tools/field-roofr.js', 'utf8');
const autosaveJs = fs.readFileSync('public/field-template-autosave.js', 'utf8');

const hidden = a => `<input type="hidden" name="project" value="1"><input type="hidden" name="action" value="${a}">`;
const usd = c => (c == null ? 'no cost yet' : '$' + (Number(c) / 100).toFixed(2));
const rev = '<input type="hidden" name="template_id" value="5"><input type="hidden" name="revision" value="3">';
const opt = (label, o = {}) => ({ label, pricing: 'margin', rate_bp: null, description: '', default_on: true, min_on: true, min_rate_bp: null, upgrades: [], ...o });
const tpl = (over = {}) => ({
  id: 5, revision: 3, active: 1,
  options: { good: opt('Good'), better: opt('Better'), best: opt('Best') },
  items: [{ option: 'good', catalog_id: 1 }, { option: 'better', catalog_id: 1 }],
  extras: [],
  ...over,
});
const X = { options: ['good', 'better', 'best'], option_labels: { good: 'Good', better: 'Better', best: 'Best' }, max_options: 12, max_upgrades: 20 };
const render = (t, x = X) => ejs.render(partial, { tr: identity, t, x, pid: 1, hidden, rev, usd }, { filename: 'views/partials/field-template-options.ejs' });
const renderEditor = pricing => ejs.render(view, {
  tr: identity, project: { id: 1 }, query: {}, asset: p => p,
  vm: { state: 'ok', extra: {
    ...X, editing: tpl({ settings: {}, options: Object.fromEntries(X.options.map(key => [key, opt(X.option_labels[key], { pricing })])) }),
    roof_kinds: [], tags: [], pricing: ['margin', 'markup'], catalog: [], preview_keys: [], templates: [],
  } },
}, { filename: 'views/tools/field-templates.ejs', includer: () => ({ template: '<%# Shared partials have their own focused render coverage. %>' }) });
const textOf = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const actions = (html) => [...html.matchAll(/name="action" value="([a-z-]+)"/g)].map(m => m[1]);

test('RX-w3-32: each option card has Default and Minimum with an on/off switch, in the option\'s profit type, inside the autosaved option form', () => {
  for (const name of ['name="pricing"', 'name="rate_pct"', 'name="default_on"', 'name="min_rate_pct"', 'name="min_on"']) assert.ok(view.includes(name), `${name} in the option form`);
  for (const pricing of ['margin', 'markup']) {
    const forms = renderEditor(pricing).match(/<form\b[^>]*data-tpl-autosave="option"[\s\S]*?<\/form>/g) || [];
    assert.equal(forms.length, 3, 'each option has its autosaved form');
    forms.forEach((form, i) => {
      const labels = form.match(/<label\b[^>]*>[\s\S]*?<\/label>/g) || [];
      assert.equal(textOf(labels.find(label => label.includes('name="rate_pct"')) || ''), `Default ${pricing} (%)`, 'default label names the profit type');
      assert.equal(textOf(labels.find(label => label.includes('name="min_rate_pct"')) || ''), `Minimum ${pricing} (%)`, 'minimum label names the profit type');
      const buttons = (form.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) || []).map(textOf);
      assert.deepEqual(buttons, [`Save ${X.option_labels[X.options[i]]}`], 'the named Save button stays in each option form');
    });
  }
  assert.ok(view.includes('type="hidden" name="default_on" value="0"') && view.includes('type="hidden" name="min_on" value="0"'), 'an unticked switch posts 0');
  assert.ok(view.includes("o.default_on === false ? '' : ' checked'") && view.includes("o.min_on === false ? '' : ' checked'"), 'a switch is on unless the template says off');
  // the option form is still the one autosaved form per option (added options share it)
  assert.equal((view.match(/data-tpl-autosave="/g) || []).length, 3, 'only details, option and items are autosaved');
  assert.ok(view.includes("x.options.concat((t.extras || []).map(e => e.key))"), 'added options are cards of the same loop');
});

test('RX-w3-29 / RX-w3-30: the partial posts five explicit actions, each its own form, none autosaved, each carrying the template id and revision', () => {
  const t = tpl({ extras: [{ key: 'x1', copy_of: 'better', label: 'Metal accent', pricing: 'margin', rate_bp: 4500, upgrades: [{ id: 'uabc123', name: 'Vent', price_cents: 45000, cost_cents: 20000, default_on: true, description: '' }] }] });
  const html = render(t);
  assert.deepEqual([...new Set(actions(html))].sort(), ['option-add', 'option-duplicate', 'option-remove', 'upgrade-add', 'upgrade-remove']);
  assert.ok(!html.includes('data-tpl-autosave'), 'no autosave on explicit actions');
  const forms = html.match(/<form[\s\S]*?<\/form>/g);
  assert.ok(forms.length >= 8);
  for (const f of forms) { assert.ok(f.includes('name="template_id"') && f.includes('name="revision"'), 'every form carries the template id and revision'); assert.ok(f.includes('action="/field/templates"')); }
  assert.ok(html.includes('name="copy_of"') && html.includes('name="profit_type"') && html.includes('name="rate_pct"') && html.includes('name="min_rate_pct"'));
  assert.ok(html.includes('name="upgrade_id" value="uabc123"'));
  assert.ok(html.includes('$450.00') && html.includes('$200.00'), 'upgrade price and cost');
  assert.ok(html.includes('Remove Metal accent') && html.includes('Duplicate Metal accent'));
});

test('RX-w3-29: no option can be added or copied until Good, Better or Best has items; at 12 options the add and duplicate forms go away', () => {
  const none = render(tpl({ items: [] }));
  assert.ok(none.includes('Add items to Good, Better or Best first'));
  assert.ok(!actions(none).includes('option-add') && !actions(none).includes('option-duplicate'));
  assert.ok(actions(none).includes('upgrade-add'), 'an upgrade can be defined before the items are');
  const extras = Array.from({ length: 10 }, (_, i) => ({ key: `x${i + 1}`, copy_of: 'good', label: `O${i + 1}`, pricing: 'margin', rate_bp: 3000, upgrades: [] }));
  const full = render(tpl({ extras })); // good + better + 10 added = 12
  assert.ok(full.includes('holds 12 options'));
  assert.ok(!actions(full).includes('option-add') && !actions(full).includes('option-duplicate'));
  assert.ok(actions(full).includes('option-remove'), 'an added option can still be removed');
  const room = render(tpl({ extras: extras.slice(0, 9) }));
  assert.ok(actions(room).includes('option-add') && actions(room).includes('option-duplicate'));
});

test('RX-w3-30: the upgrade form is gone for an option that already holds 20', () => {
  const ups = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}abcdef`, name: `U${i}`, price_cents: 100, cost_cents: null, default_on: false, description: '' }));
  const html = render(tpl({ options: { good: opt('Good', { upgrades: ups }), better: opt('Better'), best: opt('Best') } }));
  assert.equal((html.match(/name="action" value="upgrade-add"/g) || []).length, 2, 'Good is full; Better and Best still take one');
  assert.equal((html.match(/name="action" value="upgrade-remove"/g) || []).length, 20);
});

test('user text is escaped in the partial', () => {
  const t = tpl({ options: { good: opt('Good <script>x</script>', { upgrades: [{ id: 'uevil123', name: '<img src=x onerror=1>', price_cents: 100, cost_cents: null, default_on: false, description: '"><b>d</b>' }] }), better: opt('Better'), best: opt('Best') }, extras: [{ key: 'x1', copy_of: 'good', label: '<b>Metal</b> & "more"', pricing: 'margin', rate_bp: null, upgrades: [] }] });
  const html = render(t);
  assert.ok(!html.includes('<script>x</script>') && !html.includes('<img src=x') && !html.includes('<b>Metal</b>') && !html.includes('"><b>d</b>'));
  assert.ok(html.includes('&lt;b&gt;Metal&lt;/b&gt; &amp; &#34;more&#34;'));
});

test('the editor page includes the partial for a live template only, and the routes list the five actions', () => {
  assert.ok(view.includes("include('../partials/field-template-options.ejs'") && view.includes('<% if (t.active) { %><%- include'));
  for (const a of ['option-add', 'option-duplicate', 'option-remove', 'upgrade-add', 'upgrade-remove']) {
    assert.ok(tool.includes(`'${a}': (b, s) => templateOptions.`), `${a} action`);
    assert.ok(tool.includes(`'${a}': '`), `${a} flash`);
  }
  assert.ok(tool.includes('max_options: templateOptions.MAX_OPTIONS') && tool.includes('max_upgrades: templateOptions.MAX_UPGRADES'));
});

test('RX-w3-35 still holds: the autosave route has the same four sections, and add / remove of options and upgrades is not reachable from it or from the script', () => {
  const block = routes.slice(routes.indexOf('const TEMPLATE_SECTIONS'), routes.indexOf("app.get('/field/proposal/:id/proposal.pdf'"));
  assert.deepEqual([...block.matchAll(/^ {4}(title|details|option|items):/gm)].map(m => m[1]), ['title', 'details', 'option', 'items']);
  assert.ok(!/option-add|option-remove|option-duplicate|upgrade-add|upgrade-remove|template-options/.test(block), 'the route never calls the explicit actions');
  assert.ok(!/option-add|option-remove|option-duplicate|upgrade-add|upgrade-remove/.test(autosaveJs), 'the script never sends them');
  assert.ok(block.includes('setTemplateOption(scope, { ...b, template_id: id })'), 'the option section is the same store call as the Save button, so default_on, min_on and min_rate_pct ride along');
});

test('RX-w3-33: the template details form has every estimate setting (inside the autosaved details form); offer financing is not pretended', () => {
  const details = view.slice(view.indexOf('data-tpl-autosave="details"'), view.indexOf('Save template'));
  for (const name of ['name="show_qty"', 'name="show_unit_price"', 'name="setting__show_line_subtotals"', 'name="setting__show_section_subtotals"', 'name="setting__multi_select"', 'name="setting__round_qty"']) {
    assert.ok(details.includes(name), name + ' in the details form');
    if (name.startsWith('name="setting__')) assert.ok(details.includes('type="hidden" ' + name + ' value="0"'), name + ' posts 0 when unticked');
  }
  assert.ok(details.includes('t.settings.show_line_subtotals') && details.includes('t.settings.multi_select') && details.includes('t.settings.round_qty'));
  assert.ok(!/name="[^"]*financ/i.test(view + partial), 'no financing control: it needs a lender integration (vendor)');
  assert.ok(/Offer financing is not built/.test(details));
  const editor = fs.readFileSync('views/partials/field-proposal-editor.ejs', 'utf8');
  for (const name of ['name="multi_select"', 'name="setting__show_line_subtotals"', 'name="setting__show_section_subtotals"']) assert.ok(editor.includes(name), 'the proposal editor still has ' + name);
  // RX-w8-26: the proposal editor offers GoodLeap only. The box is disabled until a login is saved, and the copy says GoodLeap decides the rate.
  assert.match(editor, /name="setting__offer_financing"/);
  assert.match(editor, /!p\.financing\.connected \? 'disabled'/);
  assert.match(editor, /Connect GoodLeap under Settings/);
  assert.match(editor, /No rate or term is promised/);
});
