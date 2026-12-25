// src/crm/countdown-templates.js - W10.9 D-A6-085 (GHL parity): ready-made countdown timer presets for the people who run the offers
// (office manager, agents). Pure data, no database, no network. A preset only fills the New timer form: nothing is saved until the
// person presses Save, and a preset never carries a date, price or other figure that is not in its own words. Behind
// config.crm.countdownTemplates (CRM_COUNTDOWN_TEMPLATES); off, the New timer form is exactly as before.
import { config } from '../config.js';

export const countdownTemplatesOn = () => config.crm?.countdownTemplates === true;

export const TEMPLATES = [
  { key: 'estimate-48h', label: 'Free estimate: book within 48 hours of opening', fields: { name: 'Book your estimate', kind: 'duration', duration_min: 2880, expired_text: 'Booking closed' } },
  { key: 'offer-24h', label: 'Offer: 24 hours from first view', fields: { name: '24-hour offer', kind: 'duration', duration_min: 1440, expired_text: 'Offer ended' } },
  { key: 'friday-5pm', label: 'Weekly deadline: every Friday at 5 pm', fields: { name: 'Friday deadline', kind: 'recurring', recur_unit: 'week', recur_dow: 5, recur_time: '17:00', tz: 'America/New_York', expired_text: 'Deadline passed' } },
  { key: 'daily-5pm', label: 'Same-day cutoff: every day at 5 pm', fields: { name: 'Same-day cutoff', kind: 'recurring', recur_unit: 'day', recur_time: '17:00', tz: 'America/New_York', expired_text: 'Cutoff passed' } },
  { key: 'open-house', label: 'Open house starts (you pick the date)', fields: { name: 'Open house starts', kind: 'fixed', tz: 'America/New_York', expired_text: 'Open house started' } },
];

// The preset for a key, or null (unknown keys and a flag that is off give nothing, so a stale link just opens the blank form).
export function templateFor(key) {
  if (!countdownTemplatesOn()) return null;
  const t = TEMPLATES.find((x) => x.key === String(key || ''));
  return t ? { ...t.fields } : null;
}
export const templateList = () => (countdownTemplatesOn() ? TEMPLATES.map(({ key, label }) => ({ key, label })) : []);
