// test/i18n.pure.test.js — W1.7 D-A1-101 without a database: the translator, the language choice, the outbound locales and that every
// navigation word of the CRM and every settings page has a Spanish word.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as i18n from '../src/i18n.js';
import { TOOLKITS, SETTINGS_PAGES } from '../src/ia.js';
import { rightNow, fmt } from '../src/crm/merge-tokens.js';

test('tr looks a word up in the language and falls back to the English text; placeholders fill; a prototype key is not a word', () => {
  const es = i18n.translator('es'); const en = i18n.translator('en'); const fr = i18n.translator('fr');
  assert.equal(es('Contacts'), 'Contactos'); assert.equal(en('Contacts'), 'Contacts'); assert.equal(fr('Contacts'), 'Contacts');
  assert.equal(es('A word nobody translated'), 'A word nobody translated');
  assert.equal(es('constructor'), 'constructor'); assert.equal(es('__proto__'), '__proto__');
  assert.equal(es('Hello {name}, {n} left', { name: 'Pat', n: 3 }), 'Hello Pat, 3 left');
  assert.equal(es('x {missing}', {}), 'x {missing}');
});
test('language choice: own, else workspace, else English; unknown codes are ignored', () => {
  assert.equal(i18n.languageFor('es', 'en'), 'es'); assert.equal(i18n.languageFor(null, 'es'), 'es'); assert.equal(i18n.languageFor('', ''), 'en');
  assert.equal(i18n.languageFor('xx', 'es'), 'es'); assert.equal(i18n.languageFor('xx', 'yy'), 'en'); assert.equal(i18n.languageFor(undefined, undefined), 'en');
});
test('every CRM navigation word, toolkit name and settings page has a Spanish word', () => {
  const words = new Set();
  for (const tk of TOOLKITS) { words.add(tk.title); if (tk.key === 'crm') for (const s of tk.sections) { words.add(s.title); for (const t of s.tools) words.add(t.title); } }
  for (const p of SETTINGS_PAGES) words.add(p.title);
  const missing = i18n.missingFor('es', [...words]);
  assert.deepEqual(missing, [], `no Spanish for: ${missing.join(' | ')}`);
  assert.ok(i18n.catalogSize('es') > 100);
});
test('thirteen outbound languages, each with a usable locale', () => {
  assert.equal(i18n.OUTBOUND_LANGUAGES.length, 13);
  for (const l of i18n.OUTBOUND_LANGUAGES) assert.doesNotThrow(() => new Intl.DateTimeFormat(l.locale), l.code);
  assert.equal(i18n.outboundLocale('fr-CA'), 'fr-CA'); assert.equal(i18n.outboundLocale('nope'), 'en-US');
});
test('merge-field dates print in the outbound locale: month and weekday names change, English stays the default', () => {
  const t = Date.UTC(2026, 10, 7, 18, 0); // Saturday 7 November 2026
  assert.equal(rightNow(t, 'America/New_York').month_name, 'November');
  assert.equal(rightNow(t, 'America/New_York', 'es-US').month_name, 'noviembre');
  assert.equal(rightNow(t, 'America/New_York', 'es-US').day_of_week, 'sábado');
  assert.equal(rightNow(t, 'America/New_York', 'fr-FR').day_of_week, 'samedi');
  assert.equal(rightNow(t, 'America/New_York', 'sv-SE').month_name, 'november');
  assert.equal(fmt(t, 'UTC', { month: 'long' }, 'it-IT'), 'novembre');
  assert.equal(fmt(t, 'UTC', { month: 'long' }), 'November');
});
