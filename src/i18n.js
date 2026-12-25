// W1.7 (D-A1-101): the platform language and the outbound language.
//   Platform language: the words the app shows. `tr('English text')` looks the text up in the person's language and falls back to the English
//   text itself, so an untranslated screen simply stays English. Only static interface words are wrapped in `tr()`; a name, a note or any
//   other thing a person typed is never looked up. Order of choice: the person's own language, else the workspace's, else English.
//   Outbound language: the locale dates and times print in when a message uses {{appointment.*}} or {{right_now.*}} merge fields
//   (month and weekday names; src/crm/merge-tokens.js). Thirteen choices; the interface itself is translated into the UI_LANGUAGES only.
import { ES, ES_BODIES, ES_APP } from './i18n-es.js';
import { config } from './config.js';

export const UI_LANGUAGES = [{ code: 'en', name: 'English' }, { code: 'es', name: 'Español' }];
export const OUTBOUND_LANGUAGES = [
  { code: 'en', name: 'English', locale: 'en-US' }, { code: 'es', name: 'Spanish', locale: 'es-US' }, { code: 'fr-FR', name: 'French (France)', locale: 'fr-FR' },
  { code: 'fr-CA', name: 'French (Canada)', locale: 'fr-CA' }, { code: 'nl', name: 'Dutch', locale: 'nl-NL' }, { code: 'de', name: 'German', locale: 'de-DE' },
  { code: 'pt-BR', name: 'Portuguese (Brazil)', locale: 'pt-BR' }, { code: 'pt-PT', name: 'Portuguese (Portugal)', locale: 'pt-PT' }, { code: 'it', name: 'Italian', locale: 'it-IT' },
  { code: 'sv', name: 'Swedish', locale: 'sv-SE' }, { code: 'da', name: 'Danish', locale: 'da-DK' }, { code: 'fi', name: 'Finnish', locale: 'fi-FI' }, { code: 'nb', name: 'Norwegian', locale: 'nb-NO' },
];
const CATALOGS = { es: ES };
let esMerged = null; let esMergedKey = ''; // Batch R2 D-A1-101 + I18N_ES: the wider catalogs join only while their flag is on
const catalogFor = (lang) => {
  if (lang !== 'es') return CATALOGS[lang];
  const bodies = Boolean(config.crm?.i18nPageBodies);
  const app = Boolean(config.i18nEs);
  if (!bodies && !app) return ES;
  const key = `${bodies ? 'b' : ''}${app ? 'a' : ''}`;
  if (esMergedKey !== key) {
    // The base catalog wins on conflicts (its wording is proven); the wider catalogs only fill gaps.
    esMerged = { ...(app ? ES_APP : {}), ...ES, ...((bodies || app) ? ES_BODIES : {}) };
    esMergedKey = key;
  }
  return esMerged;
};
export const uiLanguage = (code) => (UI_LANGUAGES.some((l) => l.code === code) ? code : null);
export const outboundLocale = (code) => OUTBOUND_LANGUAGES.find((l) => l.code === code)?.locale || 'en-US';
// The language a request shows: the person's own, else the workspace's, else English.
export const languageFor = (userLanguage, workspaceLanguage) => uiLanguage(userLanguage) || uiLanguage(workspaceLanguage) || 'en';

// tr('Save', {n}) with {n} placeholders. Unknown language or text: the English text, unchanged.
export function translator(lang) {
  const cat = catalogFor(lang);
  return (text, vars) => {
    let out = cat && Object.hasOwn(cat, text) ? cat[text] : text;
    if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : m));
    return out;
  };
}
export const identity = translator('en');
// Static crew labels only. Never look up names, notes, search input or other user data.
export const crewTranslator = lang => lang === 'es' && (config.crm?.i18nPageBodies || config.i18nEs) ? translator('es') : identity;
export const missingFor = (lang, texts) => { const cat = catalogFor(lang); return [].concat(texts).filter((t) => lang !== 'en' && !(cat && Object.hasOwn(cat, t))); };
export const catalogSize = (lang) => (CATALOGS[lang] ? Object.keys(CATALOGS[lang]).length : 0);
export function catalogKeys(lang) { return CATALOGS[lang] ? Object.keys(CATALOGS[lang]) : []; }
