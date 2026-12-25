#!/usr/bin/env node
/**
 * scripts/verify-asset-integrity.mjs
 * Verifies hardened JS files match SHA-256 hashes in asset-integrity-manifest.json.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export async function verifyAssetIntegrity(targetDir) {
  const errors = [];
  const manifestPath = path.join(targetDir, 'asset-integrity-manifest.json');

  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (err) {
    return { passed: false, errors: [`Missing or invalid asset-integrity-manifest.json: ${err.message}`] };
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.map')) {
      errors.push(`Forbidden source map found in deploy dir: ${entry.name}`);
    }
  }

  for (const [filename, meta] of Object.entries(manifest.files || {})) {
    const filePath = path.join(targetDir, filename);
    try {
      const content = await fs.readFile(filePath, 'utf8');
      const actualHash = crypto.createHash('sha256').update(content).digest('hex');
      if (actualHash !== meta.sha256) {
        errors.push(`Hash mismatch for ${filename}: expected ${meta.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)}`);
      }
      if (/\/\/[#@]\s*sourceMappingURL\s*=/i.test(content)) {
        errors.push(`sourceMappingURL directive leaked into ${filename}`);
      }
    } catch (err) {
      errors.push(`Missing manifested asset ${filename}: ${err.message}`);
    }
  }

  return { passed: errors.length === 0, errors };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dirIdx = args.indexOf('--dir');
  const dir = path.resolve(dirIdx >= 0 ? args[dirIdx + 1] : 'dist/public/js');
  verifyAssetIntegrity(dir)
    .then((res) => {
      if (res.passed) {
        console.log(`Asset Integrity Verification PASSED (${dir})`);
        process.exit(0);
      }
      console.error(`Asset Integrity Verification FAILED (${res.errors.length} error(s)):`);
      for (const e of res.errors) console.error(`  - ${e}`);
      process.exit(1);
    })
    .catch((err) => {
      console.error('Verification error:', err.message);
      process.exit(1);
    });
}
