// Database health rules (KW Wave 1, F1): how complete one contact record is,
// as a 0-100 score. Pure functions over plain field values — no database, no
// clock — so the list, the dashboard widget, the tool action and the nightly
// job all read the same truth and the fixture tests can pin it exactly.
//
// The seven checks and their weights (they add to 100):
//   name        10  the record has a name at all
//   phone       20  any phone (main, mobile, work, other, or an extra phone) with at least 7 digits
//   email       20  the main email or any extra email is a plausible address
//   address     15  a street line, or a city together with a state or a postal code
//   source      10  where the contact came from is recorded; the seeded default
//                   'manual' means "nobody recorded it", so it does not count
//   tag         10  at least one tag
//   next_action 15  something is queued for this contact: an open task, a
//                   future appointment, or an open opportunity
export const HEALTH_FIELDS = [
  { key: 'name', label: 'Name', weight: 10 },
  { key: 'phone', label: 'Phone', weight: 20 },
  { key: 'email', label: 'Email', weight: 20 },
  { key: 'address', label: 'Address', weight: 15 },
  { key: 'source', label: 'Lead source', weight: 10 },
  { key: 'tag', label: 'A tag', weight: 10 },
  { key: 'next_action', label: 'A next step', weight: 15 },
];

const digits = (v) => String(v ?? '').replace(/\D/g, '');
const text = (v) => String(v ?? '').trim();

// Extra emails/phones live in JSON columns: emails are plain strings, phones
// are { label, value } rows. Accept the stored JSON text or a parsed array.
function extraValues(raw) {
  if (raw == null || raw === '') return [];
  let v = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { return []; } }
  if (!Array.isArray(v)) return [];
  return v.map((x) => (typeof x === 'string' ? x : (x && typeof x === 'object' ? String(x.value ?? '') : ''))).filter(Boolean);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function scoreContact(input = {}) {
  const phones = [input.phone, input.phone_mobile, input.phone_work, input.phone_other, ...extraValues(input.extra_phones)];
  const emails = [input.email, ...extraValues(input.extra_emails)];
  const has = {
    name: text(input.name).length > 0,
    phone: phones.some((p) => digits(p).length >= 7),
    email: emails.some((e) => EMAIL_RE.test(text(e))),
    address: text(input.address_line1).length > 0 || (text(input.city).length > 0 && (text(input.state).length > 0 || text(input.postal).length > 0)),
    source: text(input.source).length > 0 && text(input.source).toLowerCase() !== 'manual',
    tag: Array.isArray(input.tags) && input.tags.length > 0,
    next_action: !!input.has_next_action,
  };
  let score = 0;
  const present = [];
  const missing = [];
  for (const f of HEALTH_FIELDS) {
    if (has[f.key]) { score += f.weight; present.push(f.key); }
    else missing.push({ key: f.key, label: f.label, weight: f.weight });
  }
  return { score, present, missing };
}

// The project roll-up: how many contacts, the mean score, and the share of
// contacts that have each field (percent, one decimal).
export function rollUpHealth(scored) {
  const contacts = scored.length;
  const coverage = {};
  for (const f of HEALTH_FIELDS) {
    coverage[f.key] = contacts ? Math.round((scored.filter((s) => s.present.includes(f.key)).length / contacts) * 1000) / 10 : 0;
  }
  const mean = contacts ? Math.round((scored.reduce((n, s) => n + s.score, 0) / contacts) * 10) / 10 : 0;
  return { contacts, mean, coverage };
}
