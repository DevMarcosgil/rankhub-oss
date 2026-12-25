// I18N_ES off (default env): the app-wide Spanish catalog (ES_APP) stays dormant — the switcher flag is off,
// the new core-surface strings stay English, and the crew translator keeps its old CRM_I18N_PAGE_BODIES gate.
// The preference plumbing (languageFor order, /settings/language) is always on and unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translator, crewTranslator, languageFor, missingFor } from '../src/i18n.js';
import { config } from '../src/config.js';

test('the I18N_ES flag is off by default', () => {
  assert.equal(!!config.i18nEs, false);
});

test('flag off: ES_APP strings are not translated yet', () => {
  const tr = translator('es');
  // These strings live only in the new app-wide catalog; with the flag off the base catalogs answer.
  assert.equal(tr('Automations'), 'Automations');
  assert.equal(tr('Estimate'), 'Estimate');
  assert.equal(tr('Line items'), 'Line items');
  assert.equal(tr('Balance due'), 'Balance due');
  // The pre-existing base catalog still works exactly as before.
  assert.equal(tr('Contacts'), 'Contactos');
  assert.equal(tr('Sign out'), 'Cerrar sesión');
});

test('flag off: the crew translator still waits for CRM_I18N_PAGE_BODIES', () => {
  assert.equal(crewTranslator('es')('Automations'), 'Automations');
  assert.equal(crewTranslator('en')('Automations'), 'Automations');
});

test('resolution order is unchanged: the person, then the workspace, then English', () => {
  assert.equal(languageFor('es', 'en'), 'es');
  assert.equal(languageFor('en', 'es'), 'en');
  assert.equal(languageFor(null, 'es'), 'es');
  assert.equal(languageFor('', ''), 'en');
  assert.equal(languageFor('xx', 'es'), 'es');
  assert.equal(languageFor(null, null), 'en');
});

test('flag off: missingFor still reports the new strings as missing (base catalogs only)', () => {
  assert.deepEqual(missingFor('es', ['Contacts']), []);
  assert.deepEqual(missingFor('es', ['Automations']), ['Automations']);
  assert.deepEqual(missingFor('en', ['Automations']), []);
});
