// src/tools/books-compliance.js — Books PR 6a pages (spec "Routes and screens" /books/mileage, /books/mileage/new,
// /books/1099): the mileage log with its IRS rate table and year totals, the phone form for one trip, and (Task 6) the
// 1099 year totals. Every page needs books.view. Amounts need money.view (moneyGate). Writes name their permission:
//   books.edit   add, change or delete a trip
//   books.close  add an IRS mileage rate (with its irs.gov page), the 1099 CSV (spec "Owner only: ... 1099 export")
// Nothing here files or sends anything.
import { registerTool } from './registry.js';
import * as charts from '../books/charts.js';
import { gate, perform, moneyGate } from './books.js';
import * as mileage from '../books/mileage.js';
import * as rates from '../books/mileage-rates.js';
import { jobChoices } from '../books/receipts.js';
import * as team from '../field/team.js';
import { payGate } from './books-payables.js';
import * as form1099 from '../books/form1099.js';
import { visibleJobIds } from '../field/job-access.js';

export const head = (pid, active) => ({ title: 'Compliance', tabs: [['mileage', 'Mileage'], ['1099', '1099']].map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });
const thisYear = () => Number(new Date().toISOString().slice(0, 4));
export const yearOf = (v) => (/^\d{4}$/.test(String(v ?? '')) && Number(v) >= 2000 && Number(v) <= thisYear() + 1 ? Number(v) : thisYear());
const today = () => new Date().toISOString().slice(0, 10);
const idParam = (v) => (/^\d{1,18}$/.test(String(v || '')) ? Number(v) : 0);
const noBook = (pid) => ({ state: 'empty', message: 'Set up Books for this project first (Books › Settings): trips post to the book.', extra: { links: [{ label: 'Books Settings', href: `/books/settings?project=${pid}` }] } });

registerTool('books/mileage', async (ctx) => {
  const g = await gate(ctx, 'Mileage');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const year = yearOf(ctx.req.query.year);
  const outcome = await perform(ctx, perms, {
    'add-rate': { perm: 'books.close', run: (b) => mileage.addRate(s, b), done: 'Rate added. The business trips it covers were re-rated.' },
  }, `/books/mileage?project=${s.projectId}&year=${year}`);
  if (!(await charts.settingsRow(s))) return { ...noBook(s.projectId), ...outcome };
  const [log, list] = await Promise.all([mileage.listTrips(s, { year }), rates.listRates(s)]);
  return moneyGate({
    state: 'ok', view: 'books-mileage', head: head(s.projectId, 'mileage'), ...outcome,
    kpis: [{ label: 'Trips', value: log.totals.trips }, { label: 'Business miles', value: log.totals.business_miles }, { label: 'Personal miles', value: log.totals.personal_miles }, { label: 'Deduction', value: `$${charts.dollars(log.totals.deduction_cents)}` }],
    tables: [
      {
        title: `Trips in ${year}`,
        columns: [{ key: 'trip_on', label: 'Date', link: 'href' }, { key: 'job_code', label: 'Job' }, { key: 'route', label: 'From / to' }, { key: 'miles', label: 'Miles', align: 'right' }, { key: 'purpose', label: 'Purpose' }, { key: 'kind', label: 'Business' }, { key: 'rate', label: 'Rate' }, { key: 'deduction', label: 'Deduction $', align: 'right' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'driver', label: 'Driver' }],
        rows: log.rows.map((r) => ({ href: `/books/mileage-new?project=${s.projectId}&id=${r.id}`, trip_on: r.trip_on, job_code: r.job_code, route: [r.from_text, r.to_text].filter(Boolean).join(' to '), miles: r.miles, purpose: r.purpose, kind: r.business ? 'Business' : 'Personal', rate: r.rate, deduction: charts.dollars(r.deduction_cents), vehicle: r.vehicle, driver: r.driver })),
      },
      { title: 'By vehicle', columns: [{ key: 'vehicle', label: 'Vehicle' }, { key: 'trips', label: 'Trips' }, { key: 'miles', label: 'Miles', align: 'right' }, { key: 'deduction', label: 'Deduction $', align: 'right' }], rows: log.by_vehicle.map((v) => ({ vehicle: v.vehicle, trips: v.trips, miles: v.miles, deduction: charts.dollars(v.deduction_cents) })) },
      { title: 'IRS business rates', columns: [{ key: 'effective_from', label: 'From' }, { key: 'rate', label: 'Cents per mile' }, { key: 'source', label: 'Source', link: 'source_url' }], rows: list.map((r) => ({ effective_from: r.effective_from, rate: r.rate, source: r.source_label || r.source_url, source_url: r.source_url })) },
    ],
    extra: { perms, pid: s.projectId, year, years: log.years, restricted: log.restricted, truncated: log.truncated, list_cap: mileage.LIST_CAP, rows: log.rows, totals: log.totals, by_vehicle: log.by_vehicle, rates: list, rates_page: rates.RATES_PAGE },
  }, perms);
}, { cost: 'local' });

registerTool('books/mileage-new', async (ctx) => {
  const g = await gate(ctx, 'Log a trip');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const id = idParam(ctx.req.query.id);
  const here = `/books/mileage-new?project=${s.projectId}${id ? `&id=${id}` : ''}`;
  const toLog = (r) => `/books/mileage?project=${s.projectId}&year=${String(r.trip_on).slice(0, 4)}`;
  const outcome = await perform(ctx, perms, {
    'add-trip': { perm: 'books.edit', run: (b) => mileage.createTrip(s, b), done: 'Trip logged.', to: toLog },
    'update-trip': { perm: 'books.edit', run: (b) => mileage.updateTrip(s, { ...b, id }), done: 'Trip saved. Books re-posted its deduction.', to: toLog },
    'delete-trip': { perm: 'books.edit', run: () => mileage.deleteTrip(s, { id }), done: 'Trip deleted. Its entry was reversed.', to: () => `/books/mileage?project=${s.projectId}` },
  }, here);
  if (!(await charts.settingsRow(s))) return { ...noBook(s.projectId), ...outcome };
  let trip = null;
  if (id && ctx.req.method !== 'POST') {
    try { trip = await mileage.getTrip(s, id); } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message }; }
  }
  const [jobs, vehicle] = await Promise.all([jobChoices(s), mileage.lastVehicle(s)]);
  // The trip's own job is always a choice: jobChoices leaves out archived and trashed jobs, keeps the newest 200 and only
  // this login's jobs, and a select without it would post "No job" and drop the tag on any save.
  if (trip && trip.job_id != null && !jobs.some((j) => j.id === trip.job_id)) jobs.unshift({ id: trip.job_id, job_code: trip.job_code || `Job ${trip.job_id}`, customer: '' });
  return moneyGate({
    state: 'ok', view: 'books-mileage-new', head: head(s.projectId, 'mileage'), ...outcome,
    extra: { perms, pid: s.projectId, today: today(), trip, jobs, last_vehicle: vehicle },
  }, perms);
}, { cost: 'local' });

registerTool('books/1099', async (ctx) => {
  const g = await payGate(ctx, 'The 1099 summary');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if (await visibleJobIds(s)) return { state: 'empty', statusCode: 403, message: 'The 1099 summary covers every vendor payment in this book; your role sees assigned jobs only.' };
  // Spec "Owner only: ... 1099 export": the page's CSV needs books.close (the owner's Books switch, as bank-rule auto-add
  // and reconcile adjustments). Without it the reply has no table, which the CSV path answers 404 "No table to export".
  if (String(ctx.req.query.format || '') === 'csv' && !perms.books_close) return team.denied('books.close', 'The 1099 export');
  const year = yearOf(ctx.req.query.year);
  const d = await form1099.summary(s, { year });
  const th = charts.dollars(d.threshold.cents);
  const tin = (r) => (perms.books_edit || perms.books_close ? r.tax_id_last4 : r.tax_id_last4 ? 'on file' : '');
  const now = thisYear();
  return {
    state: 'ok', view: 'books-1099', head: head(s.projectId, '1099'),
    kpis: [{ label: 'Threshold', value: `$${th}${d.threshold.confirmed ? '' : ' (unconfirmed)'}` }, { label: '1099 vendors', value: d.totals.vendors }, { label: 'At or over the threshold', value: d.totals.reportable }, { label: 'W-9 missing', value: d.totals.missing_w9 }],
    tables: [
      {
        title: `1099 vendors, payments in ${year}`,
        columns: [{ key: 'name', label: 'Vendor', link: 'href' }, { key: 'company', label: 'Company' }, { key: 'address', label: 'Address' }, { key: 'tin', label: 'Tax ID (last 4)' }, { key: 'w9', label: 'W-9 on file' }, { key: 'payments', label: 'Payments' }, { key: 'paid', label: 'Paid $', align: 'right' }, { key: 'card', label: 'Card payments, not counted $', align: 'right' }, { key: 'reportable', label: 'At or over threshold' }],
        rows: d.rows.map((r) => ({ href: `/books/vendor?project=${s.projectId}&id=${r.vendor_id}`, name: r.name, company: r.company, address: r.address, tin: tin(r), w9: r.w9 ? 'Yes' : 'No', payments: r.payments, paid: charts.dollars(r.paid_cents), card: charts.dollars(r.card_cents), reportable: r.reportable ? 'Yes' : 'No' })),
      },
      {
        title: 'Not marked for 1099, paid at or over the threshold',
        columns: [{ key: 'name', label: 'Vendor', link: 'href' }, { key: 'payments', label: 'Payments' }, { key: 'paid', label: 'Paid $', align: 'right' }],
        rows: d.untracked.map((r) => ({ href: `/books/vendor?project=${s.projectId}&id=${r.vendor_id}`, name: r.name, payments: r.payments, paid: charts.dollars(r.paid_cents) })),
      },
    ],
    extra: { perms, pid: s.projectId, ...d, rows: d.rows.map((r) => ({ ...r, tax_id_last4: tin(r) })), threshold_dollars: th, years: [...new Set([year, now, now - 1, now - 2])].sort((a, b) => b - a) },
  };
}, { cost: 'local' });
