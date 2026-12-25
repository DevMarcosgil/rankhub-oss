import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadDailyTemplatePack,
  validateTemplatePackGuardrails,
  filterTemplatesByBrand,
  buildSeedPayloadsForProject,
} from '../src/field/daily-templates-seed.js';
import {
  projectBrandKey,
  isPdfEmbeddableLogo,
  classifyLogoForPdf,
  resolveBrandingFromKvRows,
  readProjectBranding,
} from '../src/field/project-branding.js';

test('200-template daily field pack has 50 per category and passes every Standing Brief guardrail', () => {
  const pack = loadDailyTemplatePack();
  assert.equal(pack.field_forms.length, 50);
  assert.equal(pack.field_checklists.length, 50);
  assert.equal(pack.pdf_and_proposal_templates.length, 50);
  assert.equal(pack.daily_field_catalog_items.length, 50);
  assert.equal(pack.counts.total_templates, 200);

  const check = validateTemplatePackGuardrails(pack);
  assert.equal(check.ok, true, `Guardrail errors: ${check.errors.join('; ')}`);
});

test('buildSeedPayloadsForProject enforces INT scope, draft-only, and NULL pricing', () => {
  assert.throws(() => buildSeedPayloadsForProject({ workspaceId: 0, projectId: 2 }), /workspaceId/);
  assert.throws(() => buildSeedPayloadsForProject({ workspaceId: 1, projectId: null }), /projectId/);

  const crr = buildSeedPayloadsForProject({ workspaceId: 1, projectId: 2, brandKey: 'crr' });
  assert.equal(crr.workspace_id, 1);
  assert.equal(crr.project_id, 2);
  assert.ok(crr.forms.length >= 25);
  assert.ok(crr.checklists.length >= 25);
  assert.ok(crr.pdfs.length >= 20);
  assert.ok(crr.catalog_items.length >= 30);
  for (const item of crr.catalog_items) {
    assert.equal(item.cost_cents, null);
    assert.equal(item.unit_price_cents, null);
  }
  const cpsFiltered = filterTemplatesByBrand('cps');
  assert.ok(cpsFiltered.field_forms.length >= 20);
});

test('Per-project branding overrides workspace branding and flags non-PDF-embeddable logos', async () => {
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  assert.equal(projectBrandKey(2, 'logo'), 'branding.logo.project.2');
  assert.equal(isPdfEmbeddableLogo(pngDataUrl), true);
  assert.equal(isPdfEmbeddableLogo('https://acmeroofing.example/logo.png'), false);

  const httpsCheck = classifyLogoForPdf('https://acmeroofing.example/logo.png');
  assert.equal(httpsCheck.valid, true);
  assert.equal(httpsCheck.pdf_embeddable, false);
  assert.match(httpsCheck.warning, /offline Proposal PDFs/i);

  const svgCheck = classifyLogoForPdf('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=');
  assert.equal(svgCheck.valid, false);

  const resolved = resolveBrandingFromKvRows(
    [
      { k: 'branding.logo', v: 'https://example.com/fallback.png' },
      { k: 'branding.color', v: '#111827' },
      { k: 'branding.logo.project.2', v: pngDataUrl },
      { k: 'branding.color.project.2', v: '#0F2942' },
    ],
    2
  );
  assert.equal(resolved.source, 'project');
  assert.equal(resolved.logo, pngDataUrl);
  assert.equal(resolved.color, '#0f2942');
  assert.equal(resolved.pdf_embeddable, true);

  const fakeQ = async () => [{ k: 'branding.logo.project.5', v: pngDataUrl }, { k: 'branding.color.project.5', v: '#c2410c' }];
  const live = await readProjectBranding(fakeQ, 1, 5);
  assert.equal(live.source, 'project');
  assert.equal(live.color, '#c2410c');
  assert.equal(live.pdf_embeddable, true);
});
