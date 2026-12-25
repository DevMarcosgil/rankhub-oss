import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  TRUE_PLAN_BUNDLE,
  resolveLegacyAppGrants,
  runAiCostSafetyProofHarness,
  buildTelephonyChecklist,
} from '../src/launch/phase0-core.js';
import {
  buildContractorOnboardingFlow,
  createWorkLogEntry,
  buildWorkLogExport,
  buildJobBrief,
  buildRoofingShapedPack,
  buildBlueprintLandingModel,
  buildBusinessInABoxTemplates,
} from '../src/launch/phase1-pilot.js';
import {
  normalizeLearnCatalogBatch,
  evaluateLearnerProgression,
  verifyStartTrackExercise,
  issueScopedMcpToken,
  authorizeMcpToolCall,
  buildExternalMcpServerRegistration,
  evaluateWorkshopPromotion,
  STARTER_FLOW_GALLERY,
  validateAutomationCanvas,
  createCodeLibraryEntry,
} from '../src/launch/phase2-college-workshop.js';
import {
  buildRebillDraftInvoice,
  provisionAgencyChildWorkspace,
  buildTrustPackage,
} from '../src/launch/phase3-scale-trust.js';

test('Phase 0 #1: One true plan bundle Free/$49/$149 flat per workspace with reconciled legacy grants', () => {
  assert.equal(TRUE_PLAN_BUNDLE.free.monthly_price_cents, 0);
  assert.equal(TRUE_PLAN_BUNDLE.pro.monthly_price_cents, 4900);
  assert.equal(TRUE_PLAN_BUNDLE.agency.monthly_price_cents, 14900);
  const freeGrants = resolveLegacyAppGrants('free');
  const proGrants = resolveLegacyAppGrants('pro');
  assert.equal(freeGrants.credit_meter, false);
  assert.equal(freeGrants.per_seat_pricing, false);
  assert.equal(freeGrants.grants.money, false);
  assert.equal(proGrants.grants.money, true);
});

test('Phase 0 #2: AI cost safety proof harness fires per-request, per-day, and per-workspace caps', () => {
  const proof = runAiCostSafetyProofHarness('free');
  assert.equal(proof.all_caps_fired, true);
  assert.equal(proof.stub_provider_calls_executed, 1);
});

test('Phase 0 #3: Telephony checklist ships dark with plain-English status and zero env var names', () => {
  const cl = buildTelephonyChecklist({});
  assert.equal(cl.live_enabled, false);
  assert.equal(cl.status_label, 'Phone calling isn’t connected yet');
  assert.equal(/TWILIO_|SID|AUTH_TOKEN/.test(JSON.stringify(cl)), false);
});

test('Phase 1 #5-10: Contractor onboarding, roofing pack, landing page, and Business-in-a-Box honor zero-invented-facts', () => {
  const ob = buildContractorOnboardingFlow({ companyName: 'Bluegrass Roofs', tradeSlug: 'roofing', planCode: 'pro' });
  assert.ok(ob.pricebook_skeleton.every((s) => s.unit_price_cents === null));
  const roof = buildRoofingShapedPack();
  assert.ok(roof.task_cards.every((c) => c.price_cents === null));
  const bib = buildBusinessInABoxTemplates();
  assert.ok(bib.every((d) => d.body_text.includes('[NEEDS YOUR WORDING]')));
  const landing = buildBlueprintLandingModel();
  assert.equal(landing.testimonials.length, 0);
  assert.ok(landing.stats.every((s) => s.source_footnote.length > 0));
  const brief = buildJobBrief({ id: 12, code: '26-02', customer_name: 'Jane' });
  assert.equal(brief.printable_one_page, true);
  const wl = createWorkLogEntry({ workspaceId: 1, summaryText: 'Created bid' });
  assert.equal(wl.append_only, true);
});

test('Phase 2 #11-20: Learn idempotent ingest, progression, sandbox exercise, MCP auth, Workshop gate, 10 flows, Code Library', () => {
  const batch = normalizeLearnCatalogBatch([
    { external_key: 'wb-1', title: 'Lesson 1', sort_order: 1 },
    { external_key: 'wb-1', title: 'Lesson 1 Updated', sort_order: 1 },
    { external_key: 'emp-1', source_kind: 'empresario_pdf', title: 'Empresario 1', sort_order: 2 },
  ], 7);
  assert.equal(batch.length, 2);
  const prog = evaluateLearnerProgression(batch, ['wb-1']);
  assert.equal(prog.completion_pct, 50);
  assert.equal(prog.next_lesson.external_key, 'emp-1');

  assert.equal(verifyStartTrackExercise({ exerciseKey: 'create_sandbox_job', observedAction: 'job.create', isSandboxProject: false }).verified, false);
  assert.equal(verifyStartTrackExercise({ exerciseKey: 'create_sandbox_job', observedAction: 'job.create', isSandboxProject: true }).verified, true);

  const tok = issueScopedMcpToken({ workspaceId: 5, scopes: ['jobs:read'] });
  assert.equal(authorizeMcpToolCall({ tokenRecord: tok.record, workspaceId: 5, requiredScope: 'jobs:read' }).allowed, true);
  assert.equal(authorizeMcpToolCall({ tokenRecord: tok.record, workspaceId: 5, requiredScope: 'money:write' }).statusCode, 403);
  assert.equal(authorizeMcpToolCall({ tokenRecord: tok.record, workspaceId: 9, requiredScope: 'jobs:read' }).statusCode, 404);

  const blocked = evaluateWorkshopPromotion({ toolSlug: 't1', securityChecklistPassed: false, ownerApprovedProdWrite: false });
  assert.equal(blocked.can_write_production, false);

  assert.equal(STARTER_FLOW_GALLERY.length, 10);
  assert.ok(STARTER_FLOW_GALLERY.every((f) => f.send_enabled === false));
  assert.equal(validateAutomationCanvas({ title: 'Followup', blocks: [{ type: 'trigger.estimate' }] }).valid, true);
  assert.equal(validateAutomationCanvas({ title: 'Bad', blocks: [{ type: 'generic.webhook' }] }).valid, false);

  const codeDoc = createCodeLibraryEntry({ workspaceId: 5, standardFamily: 'OSHA', sectionRef: '1926.501', title: 'Fall Protection' });
  assert.equal(codeDoc.private_to_workspace, true);
  assert.equal(codeDoc.republish_allowed, false);
});

test('Phase 3 #21-23: Dark rebilling integer cents, Agency self-serve gating, Trust package real health + placeholders', () => {
  const inv = buildRebillDraftInvoice({ workspaceId: 2, usageCents: 1000, markupPct: 20 });
  assert.equal(inv.total_cents, 1200);
  assert.equal(inv.charge_executed, false);
  assert.equal(provisionAgencyChildWorkspace({ parentWorkspaceId: 1, parentPlanCode: 'pro', childBrandName: 'Client A' }).statusCode, 403);
  assert.equal(provisionAgencyChildWorkspace({ parentWorkspaceId: 1, parentPlanCode: 'agency', childBrandName: 'Client A' }).statusCode, 201);
  const trust = buildTrustPackage({ health: { ok: true, db_connected: true }, latestMigration: 689 });
  assert.equal(trust.dpa_text, '[NEEDS YOUR WORDING]');
  assert.equal(trust.backup_policy_text, '[NEEDS YOUR WORDING]');
});

test('CSS guardrail: zero raw hex values outside :root in public/pack-d.css', () => {
  const css = fs.readFileSync(new URL('../public/pack-d.css', import.meta.url), 'utf8');
  const outsideRoot = css.replace(/:root\s*\{[\s\S]*?\}/, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(outsideRoot), false);
});

test('Phase 1 #6 fix: Work Log one-tap export builds JSON payload and RFC4180 CSV', () => {
  const entries = [
    { id: 1, created_at: '2026-12-09T10:00:00.000Z', actor_type: 'user', actor_label: 'Owner', category: 'onboarding', summary_text: 'Shaped starter workspace' },
    { id: 2, created_at: '2026-12-09T10:01:00.000Z', actor_type: 'mcp', actor_label: 'External AI', category: 'mcp_token_issued', summary_text: 'Issued token, "scoped" run' },
  ];
  const json = buildWorkLogExport(entries, 'json');
  assert.equal(json.format, 'json');
  assert.equal(json.body.count, 2);
  assert.equal(json.body.entries.length, 2);
  const csv = buildWorkLogExport(entries, 'csv');
  assert.equal(csv.format, 'csv');
  assert.equal(csv.filename, 'work-log-export.csv');
  const lines = csv.body.trimEnd().split('\n');
  assert.equal(lines[0], 'id,created_at,actor_type,actor_label,category,summary_text');
  assert.equal(lines[1], '1,2026-12-09T10:00:00.000Z,user,Owner,onboarding,Shaped starter workspace');
  assert.equal(lines[2], '2,2026-12-09T10:01:00.000Z,mcp,External AI,mcp_token_issued,"Issued token, ""scoped"" run"');
});

test('Phase 2 #15 fix: External MCP server registration validates name and URL, ships dark', () => {
  const ok = buildExternalMcpServerRegistration({
    workspaceId: 5,
    projectId: 22,
    serverName: 'Claude Tools',
    endpointUrl: 'https://mcp.example.com/sse',
    scopes: ['jobs:read', 'jobs:read', ' estimates:read '],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.record.live_enabled, false);
  assert.deepEqual(ok.record.scopes, ['jobs:read', 'estimates:read']);
  assert.equal(ok.record.endpoint_url, 'https://mcp.example.com/sse');

  const noName = buildExternalMcpServerRegistration({ workspaceId: 5, serverName: '', endpointUrl: 'https://mcp.example.com' });
  assert.equal(noName.ok, false);
  assert.equal(noName.statusCode, 400);

  const badUrl = buildExternalMcpServerRegistration({ workspaceId: 5, serverName: 'X Tools', endpointUrl: 'not a url' });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.statusCode, 400);

  const badScheme = buildExternalMcpServerRegistration({ workspaceId: 5, serverName: 'X Tools', endpointUrl: 'ftp://example.com/mcp' });
  assert.equal(badScheme.ok, false);
  assert.equal(badScheme.statusCode, 400);
});

test('Phase 3 #23 fix: Trust package carries the real migration number, null when unreadable', () => {
  const trust = buildTrustPackage({ health: { ok: true, db_connected: true }, latestMigration: 715 });
  assert.equal(trust.status_page.latest_migration, 715);
  const unknown = buildTrustPackage({ health: { ok: false, db_connected: false }, latestMigration: null });
  assert.equal(unknown.status_page.latest_migration, null);
});
