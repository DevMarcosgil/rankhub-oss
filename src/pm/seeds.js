// src/pm/seeds.js — realty field RF1 seeds (spec "Data model", the list under the migrations table): the Maintenance and
// Turn boards and the property checklist starters. The six property job types are code (src/field/store.js PM_TYPES).
// seedPropertyManagement is safe to press twice: a board whose name exists in the project (live or archived) is left
// exactly as it is, and a starter whose name exists is skipped (seedStarterTemplates). Nothing is sent to anyone.
import { one, q } from '../db.js';
import * as boards from '../field/boards.js';
import { seedStarterTemplates, PM_TYPES } from '../field/store.js';
import { seedIntakeForm } from './requests.js'; // realty field RF2: the maintenance request form (route 21)

// [label, kind, color, journey_step]. A label that matches one of the new board's nine built-in statuses in any case is
// that built-in (built-ins keep their own name: "In Progress"); every built-in not listed is hidden, which keeps it a
// valid move target (src/field/boards.js:276-280), and the listed statuses are put first in this order.
export const PM_BOARDS = [
  { name: 'Maintenance', job_type: 'Maintenance', statuses: [
    ['New', 'open', '#9aa5b1', 'new_lead'], ['Triaged', 'open', '#6c8cd5', 'visit_scheduled'], ['Scheduled', 'won', '#2f8f9d', 'scheduled'],
    ['In progress', 'won', '#d59a2f', 'in_progress'], ['Waiting on owner', 'open', '#8a63d2', 'bid_sent'], ['Done', 'done', '#2e7d32', 'done'],
  ] },
  { name: 'Turn', job_type: 'Turn', statuses: [
    ['Notice', 'open', '#9aa5b1', 'new_lead'], ['Vacant', 'won', '#6c8cd5', 'scheduled'], ['Make-ready', 'won', '#d59a2f', 'in_progress'],
    ['Ready', 'won', '#5aa05a', 'done'], ['Leased', 'done', '#2e7d32', 'done'],
  ] },
];

// [text, photo stage or null, days before the list date (Listing prep only, RF7)] (stages: src/field/store.js PHOTO_STAGES). No lockbox or door codes anywhere (decision 9);
// no lease wording (decision 10: the owner uploads his own lease). "Final walkthrough before closing" is named apart from
// the roofing "Final walkthrough" so a project with both keeps both.
export const PM_STARTER_TEMPLATES = [
  { name: 'Move-in inspection', items: [
    ['Photograph every room from the doorway', 'before'],
    ['Test every smoke and carbon monoxide detector', null],
    ['Open, close and lock every door and window', null],
    ['Run every faucet and flush every toilet; look under the sinks for leaks', null],
    ['Turn on every appliance and check it works', null],
    ['Photograph existing wear or damage on walls, floors and counters', 'damage'],
    ['Record the electric, water and gas meter readings', null],
    ['Count the keys, remotes and fobs handed over', null],
  ] },
  { name: 'Move-out inspection', items: [
    ['Photograph every room from the doorway', 'after'],
    ['Compare each room with the move-in photos', null],
    ['Photograph damage beyond normal wear', 'damage'],
    ['Check every appliance is clean and working', null],
    ['Check walls, floors and counters for holes, stains or burns', null],
    ['Record the electric, water and gas meter readings', null],
    ['Collect every key, remote and fob', null],
    ['Note the forwarding address the resident gave', null],
  ] },
  { name: 'Annual inspection', items: [
    ['Test smoke and carbon monoxide detectors and replace batteries', null],
    ['Check or replace the heating and air filter', null],
    ['Look under sinks and around toilets for leaks', null],
    ['Check the water heater for leaks and rust', null],
    ['Test that GFCI outlets trip and reset', null],
    ['Look for pests or droppings', null],
    ['Photograph the outside: roof edges, gutters, siding and steps', 'during'],
    ['Note anything that needs a follow-up visit', null],
  ] },
  { name: 'Rent-ready', items: [
    ['Deep clean done: kitchen, baths, floors and windows', null],
    ['Paint touch-ups or repaint done', null],
    ['Every light bulb works', null],
    ['Smoke and carbon monoxide detectors tested', null],
    ['Locks rekeyed or changed', null],
    ['Appliances tested', null],
    ['Heating and air filter replaced', null],
    ['Photograph every room for the listing', 'after'],
  ] },
  { name: 'Listing prep', items: [
    ['Walk the home with the seller and list the repairs', 'before', 56],
    ['Declutter and depersonalize each room', null, 28],
    ['Pre-listing inspection booked', null, 28],
    ['Deep clean and window washing booked', null, 14],
    ['Touch-up paint and small repairs done', null, 14],
    ['Curb appeal: lawn, beds, front door and house numbers', null, 7],
    ['Photography booked', null, 7],
    ['Yard sign and lockbox ordered', null, 7],
  ] },
  { name: 'Open-house kit', items: [
    ['Sign-in form ready on the tablet', null],
    ['Directional signs and the yard sign rider', null],
    ['Property flyers printed', null],
    ['Lights on, blinds open, temperature set', null],
    ['Valuables and medicines put away by the seller', null],
    ['Shoe covers and a trash bag', null],
    ['Walk the home before the first visitor and after the last', null],
  ] },
  { name: 'Final walkthrough before closing', items: [
    ['Agreed repairs done and receipts collected', null],
    ['Appliances, heating, air and plumbing work', null],
    ['No new damage since the last visit', 'after'],
    ['Items that stay with the home are there', null],
    ["Seller's belongings and trash removed", null],
    ['Keys and garage remotes ready for closing', null],
    ['Utilities set to transfer', null],
  ] },
  { name: 'Transaction: buyer', items: [
    ['Signed contract shared with the lender and the title company', null],
    ['Earnest money delivered and the receipt filed', null],
    ['Inspection scheduled', null],
    ['Inspection response sent', null],
    ['Appraisal ordered', null],
    ['Loan approval received', null],
    ['Title commitment reviewed', null],
    ['Final walkthrough scheduled', null],
    ['Closing date, time and place confirmed', null],
    ['Keys handed over', null],
  ] },
  { name: 'Transaction: seller', items: [
    ['Signed contract shared with the title company', null],
    ["Seller's disclosure delivered", null],
    ['Inspection access arranged', null],
    ['Repair requests answered', null],
    ['Appraisal access arranged', null],
    ['Payoff request sent', null],
    ['Utility transfer date set', null],
    ['Closing date, time and place confirmed', null],
    ['Keys and remotes handed over', null],
  ] },
  { name: 'Transaction: lease', items: [
    ['Rental application received', null],
    ["Screening done on the screening provider's own site", null],
    ["Lease prepared from the owner's own template", null],
    ['Lease signed by every adult on it', null],
    ["Deposit and first month's rent recorded", null],
    ['Move-in inspection booked', null],
    ['Keys handed over', null],
  ] },
];

async function seedBoard(scope, spec) {
  const have = await one('SELECT id FROM field_workflows WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, spec.name]);
  if (have) return { name: spec.name, workflow_id: Number(have.id), created: false };
  const made = await boards.createWorkflow(scope, { name: spec.name, job_type: spec.job_type });
  const builtins = await q('SELECT id, label FROM field_statuses WHERE workflow_id=? AND archived_at IS NULL ORDER BY sort, id', [made.id]);
  const order = [];
  for (const [label, kind, color, journey] of spec.statuses) {
    const same = builtins.find((s) => s.label.toLowerCase() === label.toLowerCase());
    order.push(same ? Number(same.id) : Number((await boards.addStatus(scope, { workflow_id: made.id, label, kind, color, journey_step: journey })).id));
  }
  for (const s of builtins) if (!order.includes(Number(s.id))) await boards.hideStatus(scope, { status_id: s.id });
  await boards.moveStatus(scope, { status_id: order[0], order: order.join(',') });
  return { name: spec.name, workflow_id: Number(made.id), created: true };
}

export async function seedPropertyManagement(scope) {
  // The Default board first: ensureWorkflows seeds it only while the project has no workflow at all, so a Maintenance board
  // made before it would leave the project with no default board.
  await boards.ensureWorkflows(scope);
  const out = [];
  for (const b of PM_BOARDS) out.push(await seedBoard(scope, b));
  const starters = await seedStarterTemplates(scope, PM_STARTER_TEMPLATES);
  const intake = await seedIntakeForm(scope); // a form that exists is returned as it is (created: false)
  return { types: PM_TYPES, boards: out, starters, intake };
}
