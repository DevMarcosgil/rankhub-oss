#!/usr/bin/env node
/**
 * scripts/audit-repo-ip-exposure.mjs
 * Read-only repository-wide IP & source-code exposure auditor.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runIpProtectionPreflight } from './ip-protection-preflight.mjs';
import { classifyAssetAccess } from '../src/security/ip-protection/authenticated-asset-gate.js';

async function walkFiles(dir) {
  const results = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...(await walkFiles(full)));
    else results.push(full);
  }
  return results;
}

export async function auditRepoIpExposure(rootDir) {
  const preflight = await runIpProtectionPreflight(rootDir);

  const publicDir = path.join(rootDir, 'public');
  const protectedPublicAssets = [];
  const publicAllowlistedAssets = [];
  for (const file of await walkFiles(publicDir)) {
    const rel = '/' + path.relative(rootDir, file).replace(/\\/g, '/');
    const cls = classifyAssetAccess(rel);
    if (cls.isProtectedAsset) protectedPublicAssets.push(rel);
    else publicAllowlistedAssets.push(rel);
  }

  const agentDocsStatus = {};
  for (const docName of ['CLAUDE.md', 'AGENTS.md']) {
    const full = path.join(rootDir, docName);
    try {
      const content = await fs.readFile(full, 'utf8');
      agentDocsStatus[docName] = {
        exists: true,
        hasIpProtectionRules: /Code\s*&\s*IP\s*Protection\s*Rules/i.test(content),
      };
    } catch {
      agentDocsStatus[docName] = { exists: false, hasIpProtectionRules: false };
    }
  }

  return {
    scannedRoot: rootDir,
    scannedAt: new Date().toISOString(),
    preflightPassed: preflight.passed,
    findingCount: preflight.findings.length,
    findings: preflight.findings,
    protectedPublicAssetCount: protectedPublicAssets.length,
    protectedPublicAssets,
    publicAllowlistedAssetCount: publicAllowlistedAssets.length,
    agentDocsStatus,
  };
}

function formatMarkdownReport(report) {
  const lines = [
    '# RankHub IP & Source-Code Exposure Audit Report',
    '',
    `- **Scanned Root:** \`${report.scannedRoot}\``,
    `- **Preflight Status:** ${report.preflightPassed ? 'PASSED (0 findings)' : `FAILED (${report.findingCount} finding(s))`}`,
    `- **Proprietary Public Assets Needing Auth Gate:** ${report.protectedPublicAssetCount}`,
    `- **Allowlisted Public Assets:** ${report.publicAllowlistedAssetCount}`,
    '',
    '## Agent Instruction Files',
  ];
  for (const [doc, st] of Object.entries(report.agentDocsStatus)) {
    lines.push(`- \`${doc}\`: ${st.exists ? (st.hasIpProtectionRules ? 'IP Rules Present' : 'MISSING IP Protection Rules') : 'Not found in scanned root'}`);
  }
  if (report.findings.length > 0) {
    lines.push('', '## Findings');
    for (const f of report.findings) {
      lines.push(`- **[${f.rule}]** \`${f.file}\` — ${f.detail}`);
    }
  }
  return lines.join('\n') + '\n';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const rootArg = args.find((a) => !a.startsWith('--')) || '.';
  auditRepoIpExposure(path.resolve(rootArg))
    .then((report) => {
      if (asJson) console.log(JSON.stringify(report, null, 2));
      else console.log(formatMarkdownReport(report));
      process.exit(report.preflightPassed ? 0 : 1);
    })
    .catch((err) => {
      console.error('Audit failed:', err.message);
      process.exit(1);
    });
}
