import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiFixPackFilename, buildAiFixPackMarkdown } from '../src/seo/ai-fix-pack.js';

test('buildAiFixPackFilename generates clean deterministic .md filenames', () => {
  assert.equal(
    buildAiFixPackFilename('https://CentralTree.pro/', 'GBP Audit', '2026-12-08'),
    'ops.example.com-gbp-audit-ai-fix-pack-2026-12-08.md'
  );
});

test('buildAiFixPackMarkdown outputs null-honest tables, GBP fixes, and brand guardrails', () => {
  const md = buildAiFixPackMarkdown({
    projectName: 'Acme Roofing',
    domain: 'acmeroofing.example',
    toolName: 'Site & GBP Audit',
    dateIso: '2026-12-08',
    brandGuardrails: ['Insured · (555) 010-0100', 'Do not claim Licensed'],
    websiteIssues: [
      { priority: 'P1', url: '/metal-roofing', issue: 'Missing meta description', current: null, recommended_fix: 'Add 150-char local KY meta description' },
    ],
    gbpFixes: [
      { field: 'Primary Category', current: 'Contractor', recommended: 'Roofing contractor' },
    ],
  });

  assert.match(md, /# AI Fix Pack — Acme Roofing \(acmeroofing.example\)/);
  assert.match(md, /Insured · \(555) 010-0100/);
  assert.match(md, /\| P1 \| \/metal-roofing \| Missing meta description \| — \| Add 150-char local KY meta description \|/);
  assert.match(md, /- \*\*Primary Category:\*\* Contractor -> Roofing contractor/);
  assert.match(md, /do not auto-publish without owner approval/i);
});
