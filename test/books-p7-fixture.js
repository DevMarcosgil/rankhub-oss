// test/books-p7-fixture.js — shared by test/books-p7-*.test.js (not a test file: the runner's glob is test/*.test.js).
// The PR 6 fixture (one book on the contractor chart, live from 2026-01-01; rows/entryDate/newJob/assignedOnly/
// memberScope/bankFor), the PR 4 manual entry helper, a closing date, and saveGrid form fields for one account.
import { q } from '../src/db.js';

export { makeBook, memberWith, net, balanced, count, journalCount, session, rows, entryDate, newJob, assignedOnly, memberScope, bankFor } from './books-p6-fixture.js';
export { manual } from './books-p4-fixture.js';

export const closeThrough = (t, date) => q('UPDATE books_settings SET closing_date=? WHERE project_id=?', [date, t.projectId]);
// { m_<id>_1: '1200.00', ... } for one account number; months is an array of up to 12 dollar strings.
export async function grid(t, number, months, note) {
  const id = await t.acct(number);
  const out = Object.fromEntries(months.map((v, i) => [`m_${id}_${i + 1}`, v]));
  if (note !== undefined) out[`note_${id}`] = note;
  return out;
}
