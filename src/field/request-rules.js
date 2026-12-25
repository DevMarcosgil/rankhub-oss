// GHL parity lane B (D-A2-135, D-A2-048): the rules of a customer job request and of the public request page, with no database.
// A request is someone asking for a visit (an inspection, a repair quote): their name, a way to reach them, where, which service,
// what they wrote and when suits them. The page settings are the owner's own words, one accent colour, the order of the form's
// sections and the services offered. Nothing here invents a price, a time or a promise: every word on the page is typed by the owner
// or is a plain field label. Custom code and tracking scripts are not part of the page (a script typed into a public page runs in
// every visitor's browser; tracking reaches outside services).
const err = (status, message) => { const e = new Error(message); e.crm = true; e.statusCode = status; return e; };
const bad = (message) => { throw err(400, message); };

export const STATUSES = ['open', 'converted', 'archived'];
export const STATUS_LABEL = { open: 'Open', converted: 'Became a job', archived: 'Archived' };
export const SOURCES = ['staff', 'page'];
// The reasons a new project starts with; the owner edits the list on the Requests page.
export const DEFAULT_REASONS = ['Duplicate request', 'Outside our service area', 'Not work we do', 'Could not reach them', 'Spam'];
export const MAX_REASONS = 20;
export const MAX_SERVICES = 30;
// The parts of the public form, in the owner's order. Contact details are always asked and always first.
export const SECTIONS = ['address', 'service', 'details', 'times'];
export const SECTION_LABEL = { address: 'Address of the property', service: 'Service', details: 'What do you need?', times: 'Days and times that suit you' };
export const DEFAULT_PAGE = { page_on: false, heading: 'Request a visit', intro: '', accent: '', button_text: 'Send request', thanks_text: 'Thank you. Your request is in, and we will contact you to set a time.', services: [], sections: [...SECTIONS] };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEX = /^#[0-9a-f]{6}$/i;
const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
const text = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, '').trim();
function short(v, max, label, { required = false } = {}) {
  const s = oneLine(v);
  if (required && !s) bad(`${label} is required`);
  if (s.length > max) bad(`${label} is limited to ${max} characters`);
  return s;
}
function long(v, max, label) {
  const s = text(v);
  if (s.length > max) bad(`${label} is limited to ${max} characters`);
  return s;
}
const lines = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/\r?\n/)).map(oneLine).filter(Boolean);

// One request, checked. services: the page's list (a page request must pick one of them when the list is not empty).
export function cleanRequest(input = {}, { services = [], fromPage = false, sections = SECTIONS } = {}) {
  const name = short(input.name, 160, 'Name', { required: true });
  const email = short(input.email, 254, 'Email').toLowerCase();
  if (email && !EMAIL.test(email)) bad('Enter a valid email');
  const phone = short(input.phone, 40, 'Phone');
  if (phone && phone.replace(/\D+/g, '').length < 7) bad('Enter a phone number with at least 7 digits');
  if (!email && !phone) bad('Leave an email or a phone number so they can be reached');
  const asked = new Set(fromPage ? sections : SECTIONS);
  const address = asked.has('address') ? short(input.address, 300, 'Address') : '';
  let service = asked.has('service') ? short(input.service, 120, 'Service') : '';
  if (fromPage && service && services.length && !services.includes(service)) bad('Choose one of the listed services');
  if (fromPage && asked.has('service') && services.length && !service) bad('Choose a service');
  if (!asked.has('service')) service = '';
  const details = asked.has('details') ? long(input.details, 4000, 'Details') : '';
  const preferredTimes = asked.has('times') ? short(input.preferred_times, 300, 'Days and times') : '';
  return { name, email, phone, address, service, details, preferred_times: preferredTimes };
}

// The archive reasons: one per line, 1 to 120 characters each, no repeats (case-insensitive), up to 20.
export function cleanReasons(v) {
  const out = [];
  for (const r of lines(v)) {
    if (r.length > 120) bad('Each reason is limited to 120 characters');
    if (!out.some((x) => x.toLowerCase() === r.toLowerCase())) out.push(r);
  }
  if (!out.length) bad('Keep at least one archive reason');
  if (out.length > MAX_REASONS) bad(`Use up to ${MAX_REASONS} archive reasons`);
  return out;
}
// A reason picked when archiving must be one of the project's reasons; the note is optional free text.
export function cleanArchive(input = {}, reasons = DEFAULT_REASONS) {
  const reason = oneLine(input.reason);
  if (!reason) bad('Choose why this request is archived');
  if (!reasons.includes(reason)) bad('Choose one of the archive reasons');
  return { reason, note: short(input.note, 500, 'Note') };
}

export function cleanServices(v) {
  const out = [];
  for (const s of lines(v)) {
    if (s.length > 120) bad('Each service is limited to 120 characters');
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > MAX_SERVICES) bad(`List up to ${MAX_SERVICES} services`);
  return out;
}
// The sections in the owner's order: a list of keys (or comma text). Unknown keys are refused; a key listed twice counts once.
export function cleanSections(v) {
  const keys = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((k) => String(k).trim()).filter(Boolean);
  const out = [];
  for (const k of keys) {
    if (!SECTIONS.includes(k)) bad('Unknown section on the request page');
    if (!out.includes(k)) out.push(k);
  }
  return out;
}
// The page editor's fields. A key left out keeps what is saved (or the default). section_<key>=1 with order_<key>=<n> also sets the sections.
export function cleanPage(raw = {}, base = DEFAULT_PAGE) {
  // A hidden "0" before a checkbox sends ["0", "1"] when ticked: the last value is the answer.
  const input = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) && k !== 'sections' ? v[v.length - 1] : v]));
  const has = (k) => input[k] !== undefined;
  const noAccent = ['1', 'on', 'true', true].includes(input.no_accent); // the "No accent colour" box: the colour input always posts a value, so this clears it
  const accent = noAccent ? '' : has('accent') ? oneLine(input.accent) : base.accent;
  if (accent && !HEX.test(accent)) bad('The accent colour is a hex colour like #1f6feb');
  let sections = base.sections;
  if (has('sections')) sections = cleanSections(input.sections);
  else if (SECTIONS.some((k) => input[`section_${k}`] !== undefined || input[`order_${k}`] !== undefined)) {
    const on = SECTIONS.filter((k) => ['1', 'on', 'true', true].includes(input[`section_${k}`]));
    const order = (k) => { const n = Number(input[`order_${k}`]); return Number.isFinite(n) ? n : SECTIONS.indexOf(k) + 1; };
    sections = on.sort((a, b) => order(a) - order(b) || SECTIONS.indexOf(a) - SECTIONS.indexOf(b));
  }
  return {
    page_on: has('page_on') ? ['1', 'on', 'true', true].includes(input.page_on) : !!base.page_on,
    heading: has('heading') ? short(input.heading, 160, 'Heading', { required: true }) : base.heading,
    intro: has('intro') ? long(input.intro, 1000, 'Intro') : base.intro,
    accent: accent ? accent.toLowerCase() : '',
    button_text: has('button_text') ? short(input.button_text, 40, 'Button text', { required: true }) : base.button_text,
    thanks_text: has('thanks_text') ? short(input.thanks_text, 500, 'Thank-you text', { required: true }) : base.thanks_text,
    services: has('services') ? cleanServices(input.services) : base.services,
    sections,
  };
}
// What the job made from a request says: how to reach the person who asked, the service, what they wrote and when suits them, in plain lines.
export function jobDescription(r) {
  return [r.phone ? `Phone: ${r.phone}` : '', r.email ? `Email: ${r.email}` : '', r.service ? `Service: ${r.service}` : '', r.details || '', r.preferred_times ? `Days and times that suit them: ${r.preferred_times}` : '', `From request #${r.id}`].filter(Boolean).join('\n').slice(0, 5000);
}
// Inline style for the accent colour: built only from a checked #rrggbb value.
export const accentStyle = (accent) => (accent && HEX.test(accent) ? `--accent:${accent.toLowerCase()}` : '');
export const parseList = (v, fallback) => { try { const x = typeof v === 'string' ? JSON.parse(v || 'null') : v; return Array.isArray(x) ? x.map(String) : fallback; } catch { return fallback; } };
