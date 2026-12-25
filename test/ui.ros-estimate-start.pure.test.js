// Start-an-estimate from both screens (owner, Dec 12): the ROS Estimates
// page gains a start form (job picker + name + kind) posting to a new ROS
// route that creates a draft field estimate and lands in the Classic
// editor; the Classic estimate editor gains a "Start a new estimate"
// panel reusing the proven Classic start form, pinned to the open job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const salesPage = read('../views/partials/ros-sales-records.ejs');
const relatedPages = read('../src/ros/ros-related-pages.js');
const relatedReads = read('../src/ros/ros-related-reads.js');
const scope = read('../src/ros/ros-request-scope.js');
const estHeader = read('../views/partials/est-header.ejs');

test('ROS Estimates page renders a start form gated on canStart', () => {
  assert.match(salesPage, /view\.canStart/, 'the form renders only when the view allows it');
  assert.match(salesPage, /<form method="post" action="\/ros\/estimates\/start">/, 'the form posts to the new ROS route');
  assert.match(salesPage, /<select name="job_id" required>/, 'a job picker is required');
  assert.match(salesPage, /<select name="kind">/, 'a kind picker is offered');
  assert.match(salesPage, /Start an estimate/, 'the card is labelled in the owner\u2019s words');
});

test('POST /ros/estimates/start creates the estimate and lands in the Classic editor', () => {
  assert.match(relatedPages, /app\.post\('\/ros\/estimates\/start'/, 'the route is registered');
  assert.match(relatedPages, /canEditMoney/, 'the handler re-checks money.edit like Classic');
  assert.match(relatedPages, /store\.startEstimate\(/, 'creation goes through the store');
  assert.match(relatedPages, /'\/field\/estimate\?project=' \+ projectId \+ '&id=' \+ created\.id/, 'success redirects to the new estimate\u2019s editor');
  assert.match(relatedReads, /createEstimate\(s, \{ job_id: args\.jobId, name: args\.name, kind: args\.kind \}\)/, 'the store creates a field estimate (ownedJob scope refuses other projects\u2019 jobs)');
  assert.match(scope, /allow\('POST', '\/ros\/estimates\/start', 'jobs', 'field', 'jobs\.view money\.edit'\)/, 'the request-scope policy exists (a route without one 404s by design)');
});

test('Classic estimate editor offers "Start a new estimate" for the same job', () => {
  assert.match(estHeader, /Start a new estimate/, 'the editor header carries the entry');
  assert.match(estHeader, /include\('\.\/est-start-form\.ejs', \{ pid, jobId: est\.job_id, jobs: \[\], canEdit: mayEdit \}\)/, 'it reuses the Classic start form pinned to the open job');
});
