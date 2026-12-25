#!/usr/bin/env node
/**
 * scripts/harden-client-assets.mjs
 * Pure Node 22 ESM client asset hardener (zero external dependencies).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function hardenJsSource(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (inSingle || inDouble || inTemplate) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (inSingle && ch === "'") {
        inSingle = false;
      } else if (inDouble && ch === '"') {
        inDouble = false;
      } else if (inTemplate && ch === '`') {
        inTemplate = false;
      }
      i += 1;
      continue;
    }

    if (ch === "'") { inSingle = true; out += ch; i += 1; continue; }
    if (ch === '"') { inDouble = true; out += ch; i += 1; continue; }
    if (ch === '`') { inTemplate = true; out += ch; i += 1; continue; }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '/' && source[i - 1] !== ':') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n') + '\n';
}

export async function hardenDirectory(srcDir, outDir) {
  await fs.mkdir(outDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  const manifest = { generatedAt: new Date().toISOString(), files: {} };

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const outPath = path.join(outDir, entry.name);

    if (entry.isDirectory()) {
      const sub = await hardenDirectory(srcPath, outPath);
      Object.assign(manifest.files, sub.files);
      continue;
    }

    if (entry.name.endsWith('.map')) continue;

    if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      const raw = await fs.readFile(srcPath, 'utf8');
      const hardened = hardenJsSource(raw);
      await fs.writeFile(outPath, hardened, 'utf8');
      const sha256 = crypto.createHash('sha256').update(hardened).digest('hex');
      manifest.files[entry.name] = {
        originalBytes: Buffer.byteLength(raw, 'utf8'),
        hardenedBytes: Buffer.byteLength(hardened, 'utf8'),
        sha256,
      };
    }
  }

  await fs.writeFile(
    path.join(outDir, 'asset-integrity-manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
  );
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const srcIdx = args.indexOf('--src');
  const outIdx = args.indexOf('--out');
  const srcDir = srcIdx >= 0 ? args[srcIdx + 1] : 'public/js';
  const outDir = outIdx >= 0 ? args[outIdx + 1] : 'dist/public/js';

  hardenDirectory(path.resolve(srcDir), path.resolve(outDir))
    .then((m) => {
      console.log(`Hardened ${Object.keys(m.files).length} JS file(s) -> ${outDir}`);
    })
    .catch((err) => {
      console.error('Asset hardening failed:', err.message);
      process.exit(1);
    });
}
