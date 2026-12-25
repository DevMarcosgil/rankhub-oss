// test/wave-f1.pure.test.js — Wave F1 pure halves (2026-12-18): B13 ROS job-detail address
// source, B19 capture focus-job context, B10 Classic next-step hero facts. No database.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ejs from 'ejs';
import { buildJobDetailViewModel } from '../src/ros/ros-jobs-suite.js';
import { buildCaptureHubViewModel } from '../src/ros/ros-capture-engine.js';

test('B13: the ROS job detail header address is the job address, never the contact fallback', () => {
  const vm = buildJobDetailViewModel({
    job: { id: 9, status: 'Needs Bid', address: '808 Barnwood Dr', contact_id: 5 },
    customer: { id: 5, name: 'Dana Sample', address: '99 Flat Roof Way' },
    projectId: 22,
  });
  assert.equal(vm.customer.address, '808 Barnwood Dr');
  assert.equal(vm.customer.contact_address, '99 Flat Roof Way');
  const noJobAddress = buildJobDetailViewModel({
    job: { id: 9, status: 'Needs Bid', address: '', contact_id: 5 },
    customer: { id: 5, name: 'Dana Sample', address: '99 Flat Roof Way' },
    projectId: 22,
  });
  assert.equal(noJobAddress.customer.address, '', 'no job address means no header address — the board agrees');
});

test('B19: capture keeps the focus job in the camera door and exposes it for the tray', () => {
  const jobs = [{ id: 42, job_code: '26-101-Sample', title: 'Roof repair', status: 'Scheduled', project_id: 22 }];
  const vm = buildCaptureHubViewModel({ jobs, projectId: 22, focusJobId: 42 });
  assert.equal(vm.focus_job.id, 42);
  const camera = vm.doors.find((d) => d.id === 'camera');
  assert.match(camera.href, /job_id=42/, 'camera opens with the job preselected');
  const plain = buildCaptureHubViewModel({ jobs, projectId: 22 });
  assert.equal(plain.focus_job, null);
  assert.equal(plain.doors.find((d) => d.id === 'camera').href, '/field/camera');
});

test('B10: the Classic next-step hero advances on the documents the job already has', async () => {
  const file = path.join(process.cwd(), 'views/partials/field-job-workflow.ejs');
  const render = (locals) => ejs.renderFile(file, { pid: 22, canEdit: true, directions: null, tr: (s) => s, ...locals }, {});
  const base = { j: { id: 7, status: 'Needs Bid', contact_id: 5 } };
  const noDocs = await render({ ...base, cjDocs: [] });
  assert.match(noDocs, /Create Estimate/, 'no documents yet: create is the next step');
  const withEstimate = await render({ ...base, cjDocs: [{ kind: 'estimate', status: 'draft' }] });
  assert.match(withEstimate, /Review Estimate/, 'an existing estimate draft replaces Create Estimate');
  assert.doesNotMatch(withEstimate, /Create Estimate/);
  const withProposal = await render({ ...base, cjDocs: [{ kind: 'proposal', status: 'draft' }] });
  assert.match(withProposal, /Preview &amp; Send Proposal|Preview & Send Proposal/);
  const completed = { j: { id: 7, status: 'Completed', contact_id: 5 } };
  const draftInvoice = await render({ ...completed, cjDocs: [{ kind: 'invoice', status: 'draft', id: 99 }] });
  assert.match(draftInvoice, /Review Invoice/);
  assert.match(draftInvoice, /doc=99/, 'the hero opens the actual draft');
  const issued = await render({ ...completed, cjDocs: [{ kind: 'invoice', status: 'issued', id: 98 }] });
  assert.match(issued, /Record Payment/);
});

// ---- F1 batch 4/5 additions: B20, B23, B9 ----

test('B20: harness_approvals is in the MCP catalog and gated on the policy flag', async () => {
  const { MCP_TOOLS, toolVisible, toRestCall } = await import('../src/api/mcp-tools.js');
  const entry = MCP_TOOLS.find((t) => t.name === 'harness_approvals');
  assert.ok(entry, 'the approvals tool must be listed for MCP clients');
  assert.equal(toolVisible('harness_approvals', (k) => k === 'policy'), true);
  assert.equal(toolVisible('harness_approvals', () => false), false, 'hidden while HARNESS_POLICY is off');
  const call = toRestCall('harness_approvals', { project: 22, action: 'list' });
  assert.equal(call.path, '/api/v1/tools/harness/approvals');
  assert.equal(call.body.project, 22);
});

test('B20: crm/documents is registered as an alias of the office documents surface', async () => {
  await import('../src/tools/office.js');
  const { getTool } = await import('../src/tools/registry.js').catch(() => import('../src/tools/index.js'));
  assert.ok(getTool('crm/documents'), 'crm/documents resolves instead of unknown-tool');
  assert.equal(getTool('crm/documents').handler, getTool('office/documents').handler, 'same handler, same data');
});

test('B23: All Tools flag-off dedupe collapses same-route entries and keeps names searchable', async () => {
  const { dedupeCatalogEntriesByRoute } = await import('../src/routes/library.js');
  const mk = (name, route, keywords = '') => ({ app: { name, route, keywords, description: '' } });
  const out = dedupeCatalogEntriesByRoute([mk('Dashboard', '/seo/dashboard'), mk('Dashboard', '/seo/dashboard'), mk('A/P', '/crm/ap'), mk('AP', '/crm/ap'), mk('Reviews', '/crm/reviews')]);
  assert.equal(out.length, 3);
  assert.match(out.find((e) => e.app.route === '/crm/ap').app.keywords, /AP/, 'the dropped alias name stays searchable');
});

test('B9: /ros/twin redirects to the Twin Studio under Grow', async () => {
  const { ROS_301_REDIRECTS } = await import('../src/ros/d4.js');
  assert.equal(ROS_301_REDIRECTS['/ros/twin'], '/ros/grow/twin');
});
