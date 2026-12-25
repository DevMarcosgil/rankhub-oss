#!/usr/bin/env node
/**
 * Idempotent 3-File Wire-In Script for RankHub Sketch Pro (PR #777 + #782)
 *
 * Usage:
 *   node scripts/wire-sketch-pro.js --dry-run   # Preview exact changes without writing
 *   node scripts/wire-sketch-pro.js             # Apply surgical wire-in (creates .bak backups)
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TARGETS = [
  {
    file: 'views/tools/field-estimate.ejs',
    marker: 'est-sketch-pro-shell.ejs',
    description: 'Include Sketch Pro shell partial on Sketch & Quantities tabs',
    apply(content) {
      if (content.includes('est-sketch-pro-shell.ejs')) return { changed: false, content };
      const snippet = "\n<% if (typeof tab === 'undefined' || tab === 'sketch' || tab === 'quantities') { %>\n  <%- include('../partials/est-sketch-pro-shell.ejs', { uiMode: typeof uiMode !== 'undefined' ? uiMode : 'classic', project, estimate, activeStep: typeof tab !== 'undefined' ? tab : 'sketch' }) %>\n<% } %>\n";
      const anchor = 'est-sketch.ejs';
      if (content.includes(anchor)) {
        const idx = content.indexOf(anchor);
        const lineEnd = content.indexOf('\n', idx);
        const pos = lineEnd === -1 ? content.length : lineEnd + 1;
        return { changed: true, content: content.slice(0, pos) + snippet + content.slice(pos) };
      }
      return { changed: true, content: content + snippet };
    }
  },
  {
    file: 'views/tools/field-estimates.ejs',
    marker: 'rhSafeMoney',
    description: 'Guard estimate table RCV/ACV/Net claim cells against $NaN',
    apply(content) {
      if (content.includes('rhSafeMoney')) return { changed: false, content };
      const helper = "<% const rhSafeMoney = (v) => { const n = Number(v); return Number.isFinite(n) ? ('$' + (n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })) : '$0.00'; }; %>\n";
      return { changed: true, content: helper + content };
    }
  },
  {
    file: 'src/ui/app-registry.js',
    marker: "'floor plan'",
    description: 'Add "sketch" and "floor plan" search keywords so ROS Search finds Sketch',
    apply(content) {
      if (content.includes("'floor plan'") || content.includes('"floor plan"')) return { changed: false, content };
      const pattern = /(keywords\s*:\s*\[)([^\]]*estimate[^\]]*)(\])/i;
      if (pattern.test(content)) {
        return {
          changed: true,
          content: content.replace(pattern, "$1$2, 'sketch', 'floor plan'$3")
        };
      }
      return { changed: false, content, note: 'Estimate keywords array not found — add sketch/floor plan manually.' };
    }
  }
];

function runWireIn(repoRoot, options) {
  const dryRun = Boolean(options && options.dryRun);
  const results = [];
  for (const t of TARGETS) {
    const abs = path.join(repoRoot, t.file);
    if (!fs.existsSync(abs)) {
      results.push({ file: t.file, status: 'missing', description: t.description });
      continue;
    }
    const before = fs.readFileSync(abs, 'utf8');
    const out = t.apply(before);
    if (!out.changed) {
      results.push({ file: t.file, status: 'already_wired_or_skipped', note: out.note || null });
      continue;
    }
    if (!dryRun) {
      fs.writeFileSync(abs + '.bak', before, 'utf8');
      fs.writeFileSync(abs, out.content, 'utf8');
    }
    results.push({ file: t.file, status: dryRun ? 'would_update' : 'updated', description: t.description });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.includes('--dry-run');
  const res = runWireIn(process.cwd(), { dryRun });
  console.log(JSON.stringify({ dryRun, results: res }, null, 2));
}

export { TARGETS, runWireIn };
