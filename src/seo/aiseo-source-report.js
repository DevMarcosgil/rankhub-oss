import { civilDay } from './aiseo-citation-backup.js';
import { priceMoney } from './aiseo-local-data.js';

const percent = (a, b) => (100 * a / b).toFixed(1) + '%';
const rate = (label, denominator) => ([num, n]) => num + ' of ' + n + ' ' + denominator + ' · ' + percent(num, n) + ' ' + label;
const withDenominator = ([num, n]) => n > 0 && num <= n;

export const SOURCE_REPORTS = {
  permits: {
    title: 'Permit activity', columns: 'Permit category | permit count',
    width: 1, valid: () => true, describe: ([count]) => count + ' permits',
    method: 'Adds counts from separate categories in the same jurisdiction and reporting window.',
  },
  rental: {
    title: 'Rental occupancy and rate', columns: 'Property group | booked nights | available nights | room revenue in cents',
    width: 3, valid: values => withDenominator(values) && (values[0] > 0 || values[2] === 0),
    describe: ([booked, available, cents]) => booked + ' of ' + available + ' nights · ' +
      percent(booked, available) + ' occupancy · ' + (booked ? priceMoney(Math.round(cents / booked)) + ' per booked night' : 'nightly rate unavailable'),
    method: 'Occupancy is booked nights divided by available nights. Nightly rate is room revenue divided by booked nights.',
  },
  housing: {
    title: 'Housing closings', columns: 'Neighborhood or property group | closing count | reported median price in cents',
    width: 2, valid: ([n, cents]) => n > 0 && cents > 0, aggregate: false,
    describe: ([n, cents]) => n + ' closings · ' + priceMoney(cents) + ' median',
    method: 'Shows the reported median for each group. Subgroup medians are insufficient to calculate a combined median.',
  },
  outcomes: {
    title: 'Workbook outcomes', columns: 'Workbook or cohort | reported outcome count | records with a measured outcome',
    width: 2, valid: withDenominator, aggregate: false, describe: rate('reported outcome rate', 'measured'),
    method: 'Divides reported outcomes by measured records for each cohort. This does not establish a treatment effect.',
  },
  materials: {
    title: 'Material performance', columns: 'Material | jobs with a callback | jobs followed',
    width: 2, valid: withDenominator, describe: rate('callback rate', 'jobs followed'),
    method: 'Divides jobs with a recorded callback by jobs followed. Differences in installation and follow-up can matter.',
  },
  claims: {
    title: 'Claim documentation outcomes', columns: 'Documentation group | recorded approvals | resolved records reviewed',
    width: 2, valid: withDenominator, describe: rate('recorded approvals', 'resolved records'),
    method: 'Divides recorded approvals by reviewed resolved records. These observations cannot predict any individual decision.',
  },
};

function singleLine(value, max) {
  return typeof value === 'string' && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : '';
}

export function summarizeSourceReport(fields, today = new Date().toISOString().slice(0, 10)) {
  const { type, start, end, reviewed } = fields;
  const report = Object.hasOwn(SOURCE_REPORTS, type) ? SOURCE_REPORTS[type] : null;
  const place = singleLine(fields.place, 120);
  const source = singleLine(fields.source, 240);
  const limitations = singleLine(fields.limitations, 320);
  const lines = typeof fields.rows === 'string' && Buffer.byteLength(fields.rows, 'utf8') <= 16000
    ? fields.rows.split(/\r?\n/u).filter(line => line.trim())
    : [];
  const issues = [];
  if (!report || !place || !source || !limitations || reviewed !== '1') {
    issues.push('Identify one report type, market, approved source and sample limitation. Confirm the groups are comparable and do not overlap.');
  }
  if (!civilDay(start) || !civilDay(end) || start > end || end > today) {
    issues.push('Enter the closed reporting dates shown in the source.');
  }
  if (!lines.length || lines.length > 40) issues.push('Paste 1–40 aggregate rows in the report’s column order.');
  if (issues.length) return { status: 'source-report-gaps', issues, copy: '' };

  const labels = new Set();
  const rows = [];
  for (const [index, line] of lines.entries()) {
    const [rawLabel, ...rest] = line.split('\t');
    const label = singleLine(rawLabel, 120);
    const key = label.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
    const values = rest.map(Number);
    if (!label || labels.has(key) || rest.length !== report.width || rest.some(value => !/^\d{1,12}$/u.test(value)) ||
        !report.valid(values)) {
      issues.push('Check row ' + (index + 1) + ': unique group, complete integer values, and valid count or denominator.');
      continue;
    }
    labels.add(key);
    rows.push({ label, values });
  }
  if (issues.length) return { status: 'source-report-gaps', issues, copy: '' };

  const totals = report.aggregate === false ? null : Array.from({length:report.width}, (_, col) =>
    rows.reduce((sum, row) => sum + row.values[col], 0));
  const copy = [
    report.title + ' in ' + place + ' | ' + start + ' to ' + end,
    'Source: ' + source, 'Sample limits: ' + limitations,
    ...rows.map(row => row.label + ' — ' + report.describe(row.values)),
    ...(totals ? ['Combined: ' + report.describe(totals)] : []),
    report.method,
  ].join('\n');
  return { status: 'source-report-ready', issues, totals, copy, method: report.method,
    nextAction: 'Review the table against the source. Copy the dated evidence, method and limitations into an editorial draft.',
  };
}
