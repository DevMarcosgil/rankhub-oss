// src/pm/tour-pdf.js — the printable buyer tour sheet (realty lane 248), drawn with the Field PDF helpers (src/field/pdf.js
// newDoc/Flow). Input is publicTour() from src/pm/tours.js: times, addresses, minutes, notes and names, never an amount, a
// phone or an email. Deterministic: the PDF dates are pinned by `at`, so the same tour renders to the same bytes.
import { newDoc, Flow } from '../field/pdf.js';

const mins = (n) => `${n} min`;
export async function tourPdf(view, { brand = '', at = new Date(0) } = {}) {
  const ctx = await newDoc({ title: `Buyer tour - ${view.title}`, at });
  const f = new Flow(ctx, `${brand ? `${brand}  ·  ` : ''}Buyer tour  ·  ${view.tour_on}`);
  if (brand) f.muted(brand);
  f.h1(view.title);
  f.text(`${view.tour_on}  ·  starts ${view.start}  ·  ends about ${view.end}`, { font: ctx.bold });
  f.muted(`For ${view.buyer_name}${view.agent_name ? `  ·  with ${view.agent_name}` : ''}`);
  f.muted(`${view.stops.length} stop${view.stops.length === 1 ? '' : 's'}  ·  ${mins(view.total_showing_minutes)} viewing  ·  ${mins(view.total_drive_minutes)} driving, as estimated by your agent`);
  f.rule();
  if (!view.stops.length) f.text('No stops yet.');
  else {
    f.table([{ label: '#', w: 0.06, align: 'left' }, { label: 'Arrive', w: 0.14, align: 'left' }, { label: 'Leave', w: 0.14, align: 'left' }, { label: 'Address', w: 0.46, align: 'left' }, { label: 'View', w: 0.1, align: 'right' }, { label: 'Drive', w: 0.1, align: 'right' }],
      view.stops.map((s) => [String(s.position), s.arrive, s.depart, s.address, mins(s.showing_minutes), s.drive_minutes ? mins(s.drive_minutes) : '']));
    const noted = view.stops.filter((s) => s.note);
    if (noted.length) { f.h2('Notes'); for (const s of noted) f.text(`${s.position}. ${s.address}: ${s.note}`); }
  }
  if (view.notes) { f.h2('From your agent'); f.text(view.notes); }
  f.space(); f.muted('Times are estimates. Drive times are typed by your agent, not from a map. Showings are confirmed with each seller.');
  f.finish();
  return Buffer.from(await ctx.doc.save({ useObjectStreams: false }));
}
