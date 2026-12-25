// test/books-p6-fixture.js — shared by test/books-p6-*.test.js (not a test file: the runner's glob is test/*.test.js).
// The PR 5 fixture (one book on the contractor chart, live from 2026-01-01; makeBook seeds the chart through
// charts.seedChart, which from Task 1 also seeds the two verified 2026 IRS mileage rates), the PR 4 bank helper, and a
// Documents file (a W-9 or any other).
import { q } from '../src/db.js';

export { makeBook, memberWith, net, balanced, count, journalCount, session, rows, entryDate, newJob, assignedOnly, memberScope } from './books-p5-fixture.js';
export { bankFor } from './books-p4-fixture.js';

export const doc = async (t, jobId, name) => Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'application/pdf',1024,?,?,'team')",
  [t.workspaceId, t.projectId, jobId, name, 'c'.repeat(64), `fixture/${t.projectId}/${name}`])).insertId);
