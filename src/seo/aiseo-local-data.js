import { civilDay } from './aiseo-citation-backup.js';

export const PRICE_MINIMUM = 5;
export const PRICE_MAXIMUM = 100;
export const PRICE_UNITS = [
  ['square', 'roofing square'], ['square foot', 'square foot'],
  ['linear foot', 'linear foot'], ['job', 'job'],
];
const MAX_CENTS = 100_000_000;
const MAX_QUANTITY = 100_000;
const MONEY = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const priceMoney = cents => MONEY.format(cents / 100);

function text(value, limit) {
  return typeof value === 'string' && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value)
    ? value.trim()
    : '';
}

function quantityOf(value) {
  if (!/^\d{1,6}(?:\.\d{1,2})?$/u.test(value)) return null;
  const quantity = Number(value);
  return quantity > 0 && quantity <= MAX_QUANTITY ? quantity : null;
}

export function estimatePriceEvidence(fields, today = new Date().toISOString().slice(0, 10)) {
  const city = text(fields.city, 100);
  const service = text(fields.service, 100);
  const source = text(fields.source, 240);
  const { start, end, unit } = fields;
  const unitLabel = PRICE_UNITS.find(([key]) => key === unit)?.[1];
  const quantity = fields.quantity ? quantityOf(fields.quantity) : null;
  const lines = typeof fields.observations === 'string'
    ? fields.observations.split(/\r?\n/u).filter(line => line.trim())
    : [];
  const issues = [];
  const validPeriod = civilDay(start) && civilDay(end) && start <= end && end <= today;
  if (!city || !service || !unitLabel) issues.push('Enter one city, service, and consistent estimate unit.');
  if (!validPeriod) issues.push('Enter an actual closed date range for the estimate sample.');
  if (!source || fields.reviewed !== '1') {
    issues.push('Name the approved deidentified source and confirm the estimates cover comparable work.');
  }
  if (fields.quantity && quantity === null) issues.push('Enter a valid calculator quantity with up to two decimals.');
  if (lines.length < PRICE_MINIMUM || lines.length > PRICE_MAXIMUM) {
    issues.push('Paste between ' + PRICE_MINIMUM + ' and ' + PRICE_MAXIMUM + ' distinct estimates.');
  }
  if (issues.length) return { status: 'price-gaps', issues, copy: '' };

  const used = new Set();
  const rates = [];
  for (const [index, line] of lines.entries()) {
    const [id, date, total, units, ...extra] = line.split('\t');
    const size = quantityOf(units);
    const cents = /^\d{1,9}$/u.test(total) ? Number(total) : 0;
    if (extra.length || !/^[a-z0-9_-]{1,48}$/iu.test(id) || !civilDay(date) ||
        date < start || date > end || cents < 1 || cents > MAX_CENTS || size === null ||
        (unit === 'job' && size !== 1) || used.has(id.toLowerCase())) {
      issues.push('Row ' + (index + 1) + ' needs a distinct reference, in-range date, positive cents and valid units.');
      continue;
    }
    used.add(id.toLowerCase());
    rates.push(Math.round(cents / size));
  }
  if (issues.length) return { status: 'price-gaps', issues, copy: '' };

  rates.sort((a, b) => a - b);
  const count = rates.length;
  const quartile = proportion => rates[Math.ceil(count * proportion) - 1];
  const typical = Math.round((rates[Math.floor((count - 1) / 2)] + rates[Math.floor(count / 2)]) / 2);
  const summary = { count, low: quartile(0.25), typical, high: quartile(0.75) };
  const scaled = quantity === null ? null : {
    low: Math.round(summary.low * quantity),
    typical: Math.round(summary.typical * quantity),
    high: Math.round(summary.high * quantity),
  };
  const copy = [
    service + ' in ' + city,
    'Sample: ' + count + ' estimates from ' + start + ' through ' + end + '. Source: ' + source + '.',
    'Median: ' + priceMoney(typical) + ' per ' + unitLabel + '. Middle half: ' +
      priceMoney(summary.low) + ' to ' + priceMoney(summary.high) + ' per ' + unitLabel + '.',
    'Method: divide each estimate total by its units, round to cents, then take the median and nearest-rank quartiles.',
    'Historical estimates for the stated sample. Actual prices depend on the work.',
  ].join('\n');
  return { status: 'price-ready', issues: [], summary, scaled, quantity, unitLabel, copy,
    method: 'Median and nearest-rank quartiles of the submitted estimates, weighted equally per estimate.',
    nextAction: 'Check the sample for comparable scope and use the dated figures with the methodology in your draft.',
  };
}
