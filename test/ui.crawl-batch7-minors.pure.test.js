// Batch 7 (classic crawl fixes, 2026-12-20) — the two real defects among the
// minors; everything else in the batch adjudicated BY DESIGN from source
// (see the lane report): /ros/shelf exists and 302s to /ros/merch,
// photos.zip's 413 is the documented 500-photo/1 GB cap with an honest
// message, and the CRM export endpoints are parameter-required or flag-off
// with deliberate anti-accident guards (a bare companies.csv hit must never
// dump the whole list).
//
// Defect 1: five real Classic pages (field/agents, field/flows, crm/lsa,
// crm/email-settings, crm/notifications) were never registered in ia.js, so
// the API schema endpoint 404'd for them while every Classic page's API
// panel linked to it. 341 of the 342 registered tools are page tools with
// handler:false — registration IS the pattern. These assertions fail on the
// old tree (toolDefinition returned null for all five).
// Defect 2: the Social messages tool linked a /social/inbox route that never
// existed; the comments inbox is the Social Planner's comments tab.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toolDefinition } from '../src/api/tools.js';

const FIVE = [['field', 'agents'], ['field', 'flows'], ['crm', 'lsa'], ['crm', 'email-settings'], ['crm', 'notifications']];

test('the five plugin/standalone pages are registered tools with schemas', () => {
  for (const [tk, slug] of FIVE) {
    const def = toolDefinition(tk, slug);
    assert.ok(def, `${tk}/${slug} must resolve in the registry`);
    assert.equal(def.key, `${tk}/${slug}`);
    assert.ok(def.input_schema && def.input_schema.type === 'object', `${tk}/${slug} carries an input schema`);
  }
});

test('no page links the never-existent /social/inbox route', () => {
  const dm = readFileSync(new URL('../src/tools/crm-social-dm-w24.js', import.meta.url), 'utf8');
  const dmView = readFileSync(new URL('../views/tools/crm-social-dm.ejs', import.meta.url), 'utf8');
  assert.ok(!dm.includes('/social/inbox'), 'tool head action must not link /social/inbox');
  assert.ok(!dmView.includes('/social/inbox'), 'empty-state copy must not link /social/inbox');
  assert.match(dm, /social\/planner\?project=\$\{ctx\.project\.id\}&tab=comments/, 'action points at the planner comments tab');
  assert.match(dmView, /social\/planner\?project=/, 'empty-state link points at the planner');
});
