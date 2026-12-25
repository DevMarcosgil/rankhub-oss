// src/tools/field-pm-offers.js — realty lane 248 pages /pm/offers (buyer offer comparison with an estimated seller net sheet)
// and /pm/tours (the multi-stop buyer tour). Every page runs through src/app.js toolPage, whose Property Management app gate
// answers a workspace without the pm app with the locked page (403) before a handler runs. Reads need properties.view; writes
// are POSTs with an `action` and need properties.edit. Entering or changing an amount (an offer, the listing's net sheet
// inputs) also needs money.view, and without money.view the page, the JSON and the matrix carry no amount at all. The net
// sheet is an estimate built only from numbers the agent types per listing (src/pm/net-sheet.js). No paid geocoding or routing
// call is made: drive minutes are typed. Nothing is sent to anyone.
import crypto from 'node:crypto';
import { registerTool } from './registry.js';
import { q } from '../db.js';
import * as team from '../field/team.js';
import { contactsOf } from '../pm/contacts.js';
import * as pm from '../pm/properties.js';
import * as of from '../pm/offers.js';
import * as ns from '../pm/net-sheet.js';
import * as tr from '../pm/tours.js';
import { dealsForProperty } from '../pm/transactions.js';
import * as cal from '../crm/calendar.js';
import { config } from '../config.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub listing records (own data)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. Offers and tours belong to a project (one per brand or business).', source: src() });
const DONE = {
  add: 'Offer added. Nothing was sent.', update: 'Offer updated.', status: 'Offer updated.', archive: 'Offer archived.', sheet: 'Net sheet inputs saved.',
  create: 'Tour made.', 'tour-update': 'Tour updated.', 'tour-status': 'Tour updated.', 'stop-add': 'Stop added.', 'stop-update': 'Stop saved.', 'stop-up': 'Stop moved.', 'stop-down': 'Stop moved.', 'stop-remove': 'Stop removed.',
  'stop-showing': 'Showing booked for the stop. It waits on the seller; nothing was sent.', share: 'Share link ready. Copy it now: it is shown once and not sent.', 'share-off': 'Share link turned off.',
};
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; if (back) { const to = typeof back === 'function' ? back(done.result, done.action) : back; if (to) vm.redirect = to; } }
  return vm;
}
const g = (permission, fn, what) => team.guard(permission, fn, what);
const both = (fn, what) => g('properties.edit', g('money.view', fn, what), what);
const failed = (e) => ({ state: 'error', statusCode: e.statusCode, message: e.message, source: src() });
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };
const post = (href, body, label) => ({ label, href, method: 'post', body });


// ---------- /pm/offers ----------
registerTool('pm/offers', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    add: both((b, s) => of.addOffer(s, b), 'Adding an offer'),
    update: both((b, s) => of.updateOffer(s, b), 'Editing an offer'),
    sheet: both((b, s) => of.saveSheet(s, b), 'Saving the net sheet inputs'),
    status: g('properties.edit', (b, s) => of.setOfferStatus(s, b), 'Changing an offer'),
    archive: g('properties.edit', (b, s) => of.archiveOffer(s, b), 'Archiving an offer'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Offers'), source: src() }, done);
  const money = !!perms.money_view;
  const propertyId = param(ctx, 'property_id');
  const here = `/pm/offers?project=${pid}`;
  let data = null; let deals = []; let counts = [];
  try {
    counts = await of.offerCounts(s);
    if (propertyId) { data = await of.listOffers(s, { property_id: propertyId }, { money }); deals = await dealsForProperty(s, propertyId); }
  } catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const properties = await pm.listProperties(s);
  const countOf = new Map(counts.map((c) => [Number(c.property_id), c]));
  const back = `${here}${propertyId ? `&property_id=${propertyId}` : ''}`;
  const matrix = data ? ns.comparisonMatrix(data.offers, { money }) : null;
  const stages = {};
  if (data && perms.properties_edit) for (const o of data.offers) if (o.opportunity_id) stages[o.id] = await of.stagesForDeal(s, o.opportunity_id);
  const actions = (o) => (!perms.properties_edit ? []
    : o.status === 'received' ? [post(back, { action: 'status', offer_id: o.id, status: 'countered' }, 'Countered'), post(back, { action: 'status', offer_id: o.id, status: 'rejected' }, 'Rejected'), post(back, { action: 'status', offer_id: o.id, status: 'withdrawn' }, 'Withdrawn')]
      : o.status === 'countered' ? [post(back, { action: 'status', offer_id: o.id, status: 'rejected' }, 'Rejected'), post(back, { action: 'status', offer_id: o.id, status: 'withdrawn' }, 'Withdrawn')]
        : o.status === 'accepted' ? [post(back, { action: 'status', offer_id: o.id, status: 'withdrawn' }, 'Withdrawn')] : []);
  const tables = [];
  if (data) {
    tables.push({
      title: `Offers on ${data.property.name}`,
      columns: [{ key: 'buyer', label: 'Buyer' }, { key: 'agent', label: "Buyer's agent" }, ...(money ? [{ key: 'price', label: 'Price' }, { key: 'net', label: 'Estimated net' }] : []),
        { key: 'financing', label: 'Financing' }, { key: 'closing', label: 'Closing' }, { key: 'status', label: 'Status' }, { key: 'actions', label: '', kind: 'actions' }],
      rows: data.offers.map((o) => ({ buyer: o.buyer_name, agent: o.agent_name, price: money ? ns.usd(o.price_cents) : undefined, net: money ? `${ns.usd(o.net.net_cents)}${o.id === data.best_net_id ? ' (highest)' : ''}` : undefined, financing: o.financing_label, closing: o.closing_on || '', status: o.status_label, actions: actions(o) })),
      note: data.offers.length ? undefined : 'No offers yet. Add the first one below.',
    });
  } else {
    tables.push({
      title: 'Listings with offers',
      columns: [{ key: 'property', label: 'Property', link: 'href' }, { key: 'offers', label: 'Offers', align: 'right', kind: 'int' }, { key: 'open', label: 'Open', align: 'right', kind: 'int' }, { key: 'accepted', label: 'Accepted', align: 'right', kind: 'int' }],
      rows: properties.map((p) => { const c = countOf.get(Number(p.id)); return { href: `${here}&property_id=${p.id}`, property: p.name, offers: c ? Number(c.n) : 0, open: c ? Number(c.open_n) : 0, accepted: c ? Number(c.accepted_n) : 0 }; }),
      note: properties.length ? undefined : 'Add a property first on Properties.',
    });
  }
  const live = data ? data.offers.filter((o) => ['received', 'countered', 'accepted'].includes(o.status)) : [];
  const vm = {
    state: 'ok', view: 'field-offers', source: src(),
    kpis: data ? [{ label: 'Offers', value: data.offers.length }, { label: 'Open', value: data.offers.filter((o) => ['received', 'countered'].includes(o.status)).length }, ...(money && live.length ? [{ label: 'Highest price', value: ns.usd(Math.max(...live.map((o) => o.price_cents))) }] : [])]
      : [{ label: 'Open offers', value: counts.reduce((a, c) => a + Number(c.open_n || 0), 0) }],
    tables,
    computed: 'The estimated net to the seller is the offer price minus the deductions you enter for this listing (commission %, closing costs, payoff, any other cost, and the transfer tax option you pick) minus the concessions and home warranty in the offer. A deduction you have not entered shows "Not entered" and is left out of the net. It is an estimate, not a closing statement.',
    extra: {
      perms, money, data, matrix, deals, stages, property_id: propertyId || '', properties,
      financing: of.FINANCING, financing_labels: of.FINANCING_LABELS, transfer_modes: money ? ns.TRANSFER_MODES : [], transfer_labels: money ? ns.TRANSFER_LABELS : {}, krs: money ? ns.KRS_142_050 : null,
      sheet_form: data && money ? { ...(data.sheet || {}), commission_pct: data.sheet?.commission_bps == null ? '' : (data.sheet.commission_bps / 100).toFixed(2), transfer_tax_pct: data.sheet?.transfer_tax_bps == null ? '' : (data.sheet.transfer_tax_bps / 100).toFixed(2),
        closing_costs: data.sheet?.closing_costs_cents == null ? '' : (Number(data.sheet.closing_costs_cents) / 100).toFixed(2), payoff: data.sheet?.payoff_cents == null ? '' : (Number(data.sheet.payoff_cents) / 100).toFixed(2), other: data.sheet?.other_cents == null ? '' : (Number(data.sheet.other_cents) / 100).toFixed(2) } : null,
    },
  };
  return finish(vm, done, (r, action) => `${here}&property_id=${r.property_id}&saved=${action}`);
}, { cost: 'local' });

// ---------- /pm/tours ----------
registerTool('pm/tours', async (ctx) => {
  if (!ctx.project) return noProject();
  const edit = (fn, what) => g('properties.edit', fn, what);
  const done = await perform(ctx, {
    create: edit((b, s) => tr.createTour(s, b), 'Making a tour'),
    'tour-update': edit((b, s) => tr.updateTour(s, b), 'Editing a tour'),
    'tour-status': edit((b, s) => tr.setTourStatus(s, b), 'Changing a tour'),
    'stop-add': edit((b, s) => tr.addStop(s, b), 'Adding a stop'),
    'stop-update': edit((b, s) => tr.updateStop(s, b), 'Editing a stop'),
    'stop-up': edit((b, s) => tr.moveStop(s, { ...b, dir: 'up' }), 'Moving a stop'),
    'stop-down': edit((b, s) => tr.moveStop(s, { ...b, dir: 'down' }), 'Moving a stop'),
    'stop-remove': edit((b, s) => tr.removeStop(s, b), 'Removing a stop'),
    'stop-showing': edit((b, s) => tr.requestStopShowing(s, b), 'Booking a showing for a stop'),
    share: edit((b, s) => tr.createTourLink(s, b), 'Making the share link'),
    'share-off': edit((b, s) => tr.revokeTourLink(s, b), 'Turning off the share link'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Buyer tours'), source: src() }, done);
  const when = ['upcoming', 'past', 'all'].includes(String(param(ctx, 'when'))) ? String(param(ctx, 'when')) : 'upcoming';
  const tourId = param(ctx, 'tour') || (done.result && done.result.tour_id) || (done.action === 'create' && done.result ? done.result.id : null);
  let rows; let tour = null;
  try {
    rows = await tr.listTours(s, { when });
    if (tourId) tour = await tr.readTour(s, tourId);
  } catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const here = `/pm/tours?project=${pid}`;
  const newLink = done.action === 'share' && done.result && done.result.token ? `${config.appUrl}${done.result.path}` : null;
  const vm = {
    state: 'ok', view: 'field-tours', source: src(),
    kpis: [{ label: 'Upcoming tours', value: rows.filter((r) => r.status === 'planned').length }, { label: 'Shared links', value: rows.filter((r) => r.shared).length }],
    tables: [{
      title: 'Buyer tours',
      columns: [{ key: 'when', label: 'When' }, { key: 'title', label: 'Tour', link: 'href' }, { key: 'buyer', label: 'Buyer' }, { key: 'stops', label: 'Stops', align: 'right', kind: 'int' }, { key: 'status', label: 'Status' }, { key: 'shared', label: 'Link' }],
      rows: rows.map((r) => ({ href: `${here}&tour=${r.id}&when=${when}`, when: `${r.tour_on} ${r.start_time}`, title: r.title, buyer: r.contact_name, stops: r.stops, status: r.status_label, shared: r.shared ? 'On' : '' })),
      note: rows.length ? undefined : 'No tours here. Make one below: pick the buyer, the date and the first stop.',
    }],
    computed: 'Each stop shows arrive and leave times worked forward from the start time: arrive = the last stop\'s leave time + the drive minutes you typed, leave = arrive + the showing minutes. Drive minutes are typed by hand; nothing calls a map or routing service.',
    extra: {
      perms, tour, rows, filter: { when }, here, new_link: newLink,
      pdf_url: tour ? `/pm/tours/${tour.id}.pdf?project=${pid}` : null,
      share_url: null, contacts: perms.properties_edit ? await contactsOf(s) : [], properties: await pm.listProperties(s), calendars: perms.properties_edit ? await cal.listCalendars(s) : [],
      request_key: crypto.randomUUID(),
    },
  };
  return finish(vm, done, (r, action) => (action === 'share' ? null : `${here}&tour=${r.tour_id || r.id}&saved=${action}`));
}, { cost: 'local' });
