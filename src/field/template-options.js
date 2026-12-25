// src/field/template-options.js — Roofr L2 (RX-w3-29, RX-w3-30): added options and upgrades in the proposal TEMPLATE editor.
// A template keeps them in field_templates.option_defaults (migration 512) in the same shape as a proposal's option_edits.options,
// so this module reuses the proposal side's own functions (addOptionEdit, duplicateOptionEdit, removeOptionEdit, addUpgradeEdit,
// removeUpgradeEdit: same validation, same cap of 12 options, same 20 upgrades per option) and a proposal made from the template
// starts with a copy (templates.js seedEditsFromTemplate). Every write takes the template row FOR UPDATE inside the workspace and
// project, needs the revision the page was opened at (409 when stale, nothing written), refuses an archived template, and is an
// explicit action: the template autosave route never reaches these.
import { tx, fail } from '../crm/store.js';
import { OPTIONS, EXTRA_KEY, readProposalTemplate, lockProposalTemplate, checkRevision, saveOptionDefaults } from './templates.js';
import { optionSpecs, addOptionEdit, duplicateOptionEdit, removeOptionEdit, addUpgradeEdit, removeUpgradeEdit } from './proposals.js';

export { MAX_OPTIONS, MAX_UPGRADES } from './proposals.js';

// Reads the template (404 outside the workspace and project), then applies one change to its option defaults in a transaction.
// edit(defaults, template) returns the new defaults; said(label) is the activity text.
async function change(scope, input, edit, said) {
  const t = await readProposalTemplate(scope, input.template_id ?? input.id);
  if (!Number(t.active)) fail(409, 'This template is archived. Restore it first.');
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, t.id);
    checkRevision(row, input);
    if (row.revision !== t.revision) fail(409, 'This template changed. Refresh before saving.'); // another save landed between the read and the lock
    const next = edit(t.option_defaults, t);
    if (t.option_defaults.settings && !next.settings) next.settings = t.option_defaults.settings; // the estimate settings survive add / remove option and upgrade
    return saveOptionDefaults(db, scope, row, next, said);
  });
}
const keyOf = (input) => String(input.option ?? input.key ?? '').trim();
const known = (t, key) => OPTIONS.includes(key) || t.extras.some(e => e.key === key);

// The options a copy can start from: Good / Better / Best that have items (an empty option has nothing to copy).
function sources(t) { return optionSpecs(t, t.option_defaults).filter(s => !s.extra).map(s => s.key); }

export const addTemplateOption = (scope, input) => change(scope, input, (defaults, t) => {
  if (!sources(t).length) fail(400, 'Add items to Good, Better or Best first: a new option starts as a copy of one of them.');
  const inp = { ...input };
  if (String(inp.rate_pct ?? '').trim() === '') delete inp.rate_pct; // a blank rate starts at the copied option's rate
  return addOptionEdit(defaults, t, inp);
}, 'option added');

export const duplicateTemplateOption = (scope, input) => change(scope, input, (defaults, t) => {
  if (!optionSpecs(t, defaults).length) fail(400, 'Add items to Good, Better or Best first.');
  return duplicateOptionEdit(defaults, t, input);
}, 'option duplicated');

export const removeTemplateOption = (scope, input) => change(scope, input, (defaults) => {
  if (!EXTRA_KEY.test(keyOf(input))) fail(400, 'Only an added option can be removed; Good, Better and Best stay on the template');
  return removeOptionEdit(defaults, keyOf(input));
}, 'option removed');

export const addTemplateUpgrade = (scope, input) => change(scope, input, (defaults, t) => {
  if (!known(t, keyOf(input))) fail(400, "Pick one of this template's options for the upgrade");
  return addUpgradeEdit(defaults, keyOf(input), input);
}, 'upgrade added');

export const removeTemplateUpgrade = (scope, input) => change(scope, input, (defaults, t) => {
  if (!known(t, keyOf(input))) fail(400, "Pick one of this template's options");
  return removeUpgradeEdit(defaults, keyOf(input), String(input.upgrade_id ?? input.upgrade ?? ''));
}, 'upgrade removed');
