// Calendar setup (GHL parity wave 2, lane 18): the services menu with staff and add-ons, rooms and equipment, locations,
// fixed-date events, rentals and connected Outlook / iCloud calendars. Opens from Calendars > Services, Rooms & Rentals.
// Reads on GET; writes are POSTs with an `action` (viewers get 403 from security.permissionFor). Defining services, rooms,
// events and listings is an owner/admin action; anyone who can write books or cancels a stay and connects their own calendar.
import { randomUUID } from 'node:crypto';
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as cal from '../crm/calendar.js';
import * as svc from '../crm/calendar-services.js';
import * as rentals from '../crm/rentals.js';
import * as rnotify from '../crm/rental-notify.js'; // W3.2 D-A2-100: rental messages
import * as RP from '../crm/rental-pricing.js';
import * as conns from '../crm/calendar-connections.js';
import * as crm from '../crm/store.js';
import { zoomReady } from '../crm/calendar-meetings.js';
import { config } from '../config.js';
import { workspaceDisplay } from '../launch/feature-panel.js';
import { RESOURCE_KINDS, dollars, FEE_UNITS } from '../crm/service-rules.js';

import { getBookingLinkRule } from '../field/booking-link.js';

const TABS = [['services', 'Services'], ['resources', 'Rooms & equipment'], ['events', 'Events'], ['rentals', 'Rentals'], ['connections', 'Connected calendars']];
const OWNER = new Set(['save-service', 'set-service-staff', 'set-service-resources', 'save-addon', 'save-resource', 'save-location', 'save-event', 'cancel-event', 'save-listing', 'save-category', 'delete-category', 'add-rental-block', 'remove-rental-block', 'save-rental-notice', 'delete-rental-notice', 'seed-rental-notices', 'test-rental-notice', 'import-ics']);
// Lane B D-A2-098: the import's own counts are the message, so the page is shown (not redirected) after it.
const icsMessage = (r) => `Calendar file read: ${r.added} added, ${r.updated} moved, ${r.unchanged} already there${r.past ? `, ${r.past} in the past skipped` : ''}${r.skipped ? `, ${r.skipped} cancelled or unreadable skipped` : ''}${r.over_limit ? `, ${r.over_limit} over the 300 blocked ranges limit` : ''}${r.too_long ? `, ${r.too_long} longer than two years skipped` : ''}.${r.conflicts.length ? ` ${r.conflicts.length} overlap a booked stay and were not imported: ${r.conflicts.slice(0, 5).map((c) => `${c.start} to ${c.end}`).join('; ')}${r.conflicts.length > 5 ? '; ...' : ''}.` : ''}${r.not_in_file ? ` ${r.not_in_file} imported earlier are no longer in this file; they stay blocked until you open them again.` : ''}`;
const DONE = {
  'save-service': 'Service saved.', 'set-service-staff': 'Staff saved.', 'set-service-resources': 'Rooms and equipment saved.', 'save-addon': 'Add-on saved.', 'save-resource': 'Saved.', 'save-location': 'Location saved.',
  'save-event': 'Event saved.', 'cancel-event': 'Event cancelled, and so was every booking on it.', 'save-listing': 'Listing saved.', 'book-stay': 'Stay booked.', 'cancel-stay': 'Stay cancelled.', 'change-stay': 'Stay changed.', 'save-category': 'Category saved.', 'delete-category': 'Category removed. Its listings are kept.', 'add-rental-block': 'Dates blocked.', 'remove-rental-block': 'Dates are open again.',
  'save-rental-notice': 'Message saved.', 'delete-rental-notice': 'Message removed.', 'seed-rental-notices': 'Starting messages added. All of them are off: read each one and switch on the ones you want.', 'test-rental-notice': 'Test sent to you as an alert. Nothing went to a guest.',
  'connect-icloud': 'iCloud calendar connected. Its busy times load within a few minutes.', 'connect-google': 'Google Calendar linked. Its busy times load within a few minutes.', 'connect-calendly': 'Calendly connected for busy time. Its busy times load within a few minutes.', 'disconnect': 'Calendar disconnected.', 'sync-now': 'Synced.', 'write-back': 'Saved. Only one calendar is the primary one that new bookings are written to.', 'check-conflicts': 'Saved.',
};
const link = (ctx, extra = {}) => `/crm/calendar-setup?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));

registerTool('crm/calendar-setup', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Calendars belong to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const manage = can(req.auth, 'admin');
  const tabList = [...TABS];
  if (manage && req.apps?.has('field')) tabList.push(['field-link', 'Booking to Field']);
  if ((await workspaceDisplay(s.workspaceId)).rentalGrid) tabList.push(['rental-grid', 'Rental grid']); // W3.3 D-A2-097: the grid tab exists only with CRM_RENTAL_GRID
  const tab = tabList.some(([k]) => k === b.tab) ? b.tab : 'services';
  const vm = { state: 'ok', view: 'crm-calendar-setup', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  // A calendar's own wall-clock date and time -> a UTC instant (events are entered in the calendar's time zone).
  const instant = async (calendarId, date, time) => { const c = await cal.readCalendar(s, calendarId); return Date.parse(cal.localToIso(date, time, c.timezone)); };

  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'save-service': () => svc.saveService(s, b),
      'set-service-staff': () => svc.setServiceStaff(s, { ...b, service_id: b.service_id, user_ids: list(b.user_ids) }), // W3.2 D-A2-039: role_<id> and price_<id> come with the people
      'set-service-resources': () => svc.setServiceResources(s, { service_id: b.service_id, resources: list(b.resource_ids).map((id) => ({ resource_id: id, qty: b[`qty_${id}`] || 1 })) }),
      'save-addon': () => svc.saveAddon(s, b),
      'save-resource': () => svc.saveResource(s, b),
      'save-location': () => svc.saveLocation(s, b),
      'save-event': async () => {
        const cid = b.event_id ? await svc.eventCalendarOf(s, b.event_id) : b.calendar_id;
        return svc.saveEvent(s, { ...b, start_ms: await instant(cid, b.start_date, b.start_time), end_ms: await instant(cid, b.end_date, b.end_time) });
      },
      'cancel-event': () => svc.cancelEvent(s, b),
      'save-listing': () => rentals.saveListing(s, b),
      'save-category': () => rentals.saveCategory(s, b), 'delete-category': () => rentals.deleteCategory(s, b),
      'add-rental-block': () => rentals.addBlock(s, b), 'remove-rental-block': () => rentals.removeBlock(s, b),
      ...(rentals.icsOn() ? { 'import-ics': () => rentals.importIcs(s, b) } : {}), // lane B D-A2-098 (CRM_RENTAL_ICS_IMPORT)
      'save-rental-notice': () => rnotify.saveNotice(s, b), 'delete-rental-notice': () => rnotify.deleteNotice(s, b), 'seed-rental-notices': () => rnotify.seedNotices(s), 'test-rental-notice': () => rnotify.testNotice(s, b),
      'change-stay': () => rentals.changeStay(s, { ...b, addon_ids: b.addon_ids === undefined ? undefined : list(b.addon_ids) }),
      'book-stay': () => rentals.bookStay(s, { ...b, addon_ids: list(b.addon_ids), request_key: b.request_key || randomUUID() }),
      'cancel-stay': () => rentals.cancelStay(s, b),
      'connect-icloud': () => conns.connectIcloud(s, b),
      'connect-google': () => conns.connectGoogle(s), // Batch R2 GHL-059
      'connect-calendly': () => conns.connectCalendly(s, b), // Batch R2 D-A2-037
      'disconnect': () => conns.disconnect(s, b, { isAdmin: manage }),
      'sync-now': () => conns.syncNow(s, b),
      'write-back': () => conns.setWriteBack(s, b),
      'check-conflicts': () => conns.setConflictCheck(s, b), // W3.3 GHL-061
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER.has(action) && !manage) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can change this.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = action === 'import-ics' ? icsMessage(vm.result) : DONE[action];
        const keep = { tab }; for (const k of ['calendar', 'listing']) if (b[k]) keep[k] = String(b[k]);
        if (action !== 'import-ics') vm.redirect = link(ctx, { ...keep, saved: action });
      } catch (e) { if (!e.crm && !(e instanceof SyntaxError)) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }

  const calendars = await cal.listCalendars(s);
  const extra = { tab, tabs: tabList, canManage: manage, saved: b.saved || '', error: b.error || '', money: dollars, resourceKinds: RESOURCE_KINDS, feeUnits: FEE_UNITS };
  const pickCal = (type) => { const own = calendars.filter((c) => c.calendar_type === type); return { own, selected: own.find((c) => c.id === Number(b.calendar)) || own[0] || null }; };
  if (tab === 'field-link') {
    const selected = calendars.find((item) => item.id === Number(b.calendar)) || calendars[0];
    Object.assign(extra, { calendars, selected, bookingLinkRule: selected ? await getBookingLinkRule(s, selected.id) : null });
  } else if (tab === 'services') {
    const { own, selected } = pickCal('service');
    Object.assign(extra, { calendars: own, selected, locations: await svc.listLocations(s), resources: await svc.listResources(s), users: await cal.workspaceUsers(s) });
    if (selected) Object.assign(extra, { services: await svc.listServices(s, selected.id), addons: await svc.listAddons(s, selected.id) });
  } else if (tab === 'resources') {
    Object.assign(extra, { resources: await svc.listResources(s), locations: await svc.listLocations(s) });
  } else if (tab === 'events') {
    const { own, selected } = pickCal('event');
    Object.assign(extra, { calendars: own, selected });
    if (selected) extra.events = await svc.listEvents(s, selected.id, { includeCancelled: true });
  } else if (tab === 'rental-grid') {
    extra.grid = await rentals.rentalGrid(s, { from: b.from, days: b.days });
    if (config.crm?.rentalGridDrag === true) extra.grid_drag = true; // lane B D-A2-097: drag across free nights to start a booking
  } else if (tab === 'rentals') {
    const listings = await rentals.listListings(s);
    const selected = listings.find((l) => l.id === Number(b.listing)) || listings[0] || null;
    // Lane B: the form a listing carries (D-A2-029), the calendar file import (D-A2-098) and the nights picked on the grid (D-A2-097).
    if (rentals.formsOn()) Object.assign(extra, { forms_on: true, forms: await rentals.formChoices(s) });
    if (rentals.icsOn()) extra.ics_on = true;
    const ymdOk = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (config.crm?.rentalGridDrag === true && ymdOk(b.start) && ymdOk(b.end) && b.end > b.start) extra.prefill = { start: b.start, end: b.end };
    Object.assign(extra, ...(config.crm?.rentalUnits === true ? [{ units_on: true }] : []), { categories: await rentals.listCategories(s),blocks: selected ? await rentals.listBlocks(s, selected.id) : [], notices: await rnotify.listNotices(s), noticeKinds: RP.NOTICE_KINDS.map((k) => ({ key: k, label: RP.KIND_LABEL[k] })), noticeVars: RP.NOTICE_VARS, listings, selected, stays: await rentals.listStays(s, { listingId: selected?.id, includeCancelled: false }), contacts: (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name })), requestKey: randomUUID() });
  } else {
    Object.assign(extra, { connections: await conns.listConnections(s, { all: manage }), providers: conns.providerStatus(), zoomReady: zoomReady(), me: s.userId });
  }
  vm.kpis = [{ label: 'Calendars', value: calendars.length }];
  vm.head = { title: 'Calendar setup', tabs: [{ label: 'Calendars', href: `/crm/calendars?project=${ctx.project.id}`, active: false }, ...tabList.map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k }))], actions: [] };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
