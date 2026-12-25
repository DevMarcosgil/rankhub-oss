// AISEO-164: calculate draft publication dates from operator-supplied local season anchors.
// No forecast, geocoding, network call, queued task, or publication occurs here.
const DAY = 86_400_000;
const MAX_TRIGGERS = 52;
const MAX_LEAD_DAYS = 366;
const BASIS = 'Dates are based only on the supplied local planning anchors and lead times. They are not a forecast or a scheduled publication.';

function civilDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date : null;
}

function leadTime(value) {
  // Form controls commonly supply string values; do not coerce arbitrary JS types.
  const n = typeof value === 'string' && /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : value;
  return Number.isInteger(n) && n >= 1 && n <= MAX_LEAD_DAYS ? n : null;
}

export function buildSeasonalContentCalendar(input) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const issues = [];
  const issue = (field, message) => issues.push({field, message});
  function fieldText(value, field, name, maxLength) {
    if (typeof value === 'string') {
      const clean = value.trim().replace(/\s+/gu, ' ');
      if (clean.length > 0 && clean.length <= maxLength && !/[\u0000-\u001F\u007F]/.test(clean)) return clean;
    }
    issue(field, `Enter ${name} as plain text (1–${maxLength} characters).`);
    return null;
  }

  const trade = fieldText(data.trade, 'trade', 'the trade', 100);
  const region = fieldText(data.region, 'region', 'the local service region', 160);
  const entries = [];
  const seen = new Set();
  if (!Array.isArray(data.triggers) || data.triggers.length < 1 || data.triggers.length > MAX_TRIGGERS) {
    issue('triggers', `Enter 1–${MAX_TRIGGERS} local seasonal triggers.`);
  } else {
    for (const [i, trigger] of data.triggers.entries()) {
      const prefix = `triggers[${i}]`;
      if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) {
        issue(prefix, 'Enter a trigger with a label, a local planning date, a lead time, a source, and a draft action.');
        continue;
      }
      const label = fieldText(trigger.label, `${prefix}.label`, 'the trigger label', 120);
      const source = fieldText(trigger.source, `${prefix}.source`, 'the basis for this local planning date', 300);
      const action = fieldText(trigger.action, `${prefix}.action`, 'the draft content topic or action', 300);
      const date = civilDate(trigger.date);
      if (!date) issue(`${prefix}.date`, 'Enter a real local planning date using YYYY-MM-DD.');
      const leadDays = leadTime(trigger.leadDays);
      if (leadDays === null) issue(`${prefix}.leadDays`, `Enter a whole lead time of 1–${MAX_LEAD_DAYS} calendar days.`);
      if (!label || !date || leadDays === null || !source || !action) continue;

      // Use UTC only for civil-date arithmetic, not to interpret the local date as an instant.
      const draftDate = new Date(date.getTime() - leadDays * DAY);
      if (draftDate.getUTCFullYear() < 1) {
        issue(`${prefix}.leadDays`, 'Choose a lead time that leaves the draft date in year 0001 or later.');
        continue;
      }
      const key = JSON.stringify([trigger.date, label.toLowerCase(), action.toLowerCase()]);
      if (seen.has(key)) {
        issue(prefix, 'This trigger date, label, and draft action already appear in this plan.');
        continue;
      }
      seen.add(key);
      entries.push({label, triggerDate: trigger.date, publishDate: draftDate.toISOString().slice(0, 10), leadDays, source, action});
    }
  }
  if (issues.length) {
    return {status: 'invalid', trade, region, entries: [], issues, nextAction: 'Fix the marked fields to calculate draft dates.', basis: BASIS};
  }
  entries.sort((a, b) => a.publishDate < b.publishDate ? -1 : a.publishDate > b.publishDate ? 1 : 0);
  return {
    status: 'scheduled', trade, region, entries, issues,
    nextAction: 'Review the earliest suggested date and assign its draft action. Confirm local timing before publishing.',
    basis: BASIS,
  };
}
