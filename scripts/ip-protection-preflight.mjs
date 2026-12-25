#!/usr/bin/env node
/**
 * scripts/ip-protection-preflight.mjs
 * CI preflight scanner for RankHub IP & Source-Code Protection (Waves 1–3).
 */

import fs from 'node:fs/promises';
import path from 'node:path';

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
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(full)));
    } else {
      results.push(full);
    }
  }
  return results;
}

const CLIENT_SECRET_PATTERNS = [
  { id: 'SOURCE_MAP_DIRECTIVE', re: /\/\/[#@]\s*sourceMappingURL\s*=/i },
  { id: 'PRIVATE_KEY_BLOCK', re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/ },
  { id: 'SYSTEM_PROMPT_LEAK', re: /\b(?:SYSTEM_PROMPT|AGENT_SYSTEM_PROMPT)\s*[:=]\s*['"`]/ },
  { id: 'HARDCODED_API_KEY', re: /\b(?:sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{35}|ghp_[A-Za-z0-9]{36})\b/ },
];

const VIEW_LEAK_PATTERNS = [
  { id: 'PROCESS_ENV_IN_VIEW', re: /\bprocess\.env\b/ },
  { id: 'INLINE_SCRIPT_VIOLATION', re: /<script(?![^>]*\bsrc=)[^>]*>/i },
];

const SERVER_LEAK_PATTERNS = [
  { id: 'UNSAFE_STATIC_ROOT', re: /express\.static\s*\(\s*(?:__dirname|process\.cwd\(\)|['"`]\.['"`]|['"`]\.?\/?(?:src|views|migrations|scripts|docs)['"`])/ },
  { id: 'RAW_STACK_RESPONSE', re: /res\.(?:json|send)\s*\([^)]*err\.stack/ },
  { id: 'PROCESS_ENV_RENDER_LEAK', re: /res\.render\s*\([^)]*process\.env/ },
];

export async function runIpProtectionPreflight(rootDir) {
  const findings = [];

  const publicDir = path.join(rootDir, 'public');
  for (const file of await walkFiles(publicDir)) {
    const rel = path.relative(rootDir, file);
    if (file.endsWith('.map')) {
      findings.push({ rule: 'PUBLIC_SOURCE_MAP_FILE', file: rel, detail: 'Source map shipped in public/' });
      continue;
    }
    if (/\.(?:js|mjs|css|html|json)$/i.test(file)) {
      const text = await fs.readFile(file, 'utf8');
      for (const pat of CLIENT_SECRET_PATTERNS) {
        if (pat.re.test(text)) {
          findings.push({ rule: pat.id, file: rel, detail: `Matched ${pat.id} in public asset` });
        }
      }
    }
  }

  const viewsDir = path.join(rootDir, 'views');
  for (const file of await walkFiles(viewsDir)) {
    if (!/\.(?:ejs|html)$/i.test(file)) continue;
    const rel = path.relative(rootDir, file);
    const text = await fs.readFile(file, 'utf8');
    for (const pat of [...CLIENT_SECRET_PATTERNS, ...VIEW_LEAK_PATTERNS]) {
      if (pat.re.test(text)) {
        findings.push({ rule: pat.id, file: rel, detail: `Matched ${pat.id} in view template` });
      }
    }
  }

  const srcDir = path.join(rootDir, 'src');
  for (const file of await walkFiles(srcDir)) {
    if (!/\.(?:js|mjs)$/i.test(file)) continue;
    const rel = path.relative(rootDir, file);
    const text = await fs.readFile(file, 'utf8');
    for (const pat of SERVER_LEAK_PATTERNS) {
      if (pat.re.test(text)) {
        findings.push({ rule: pat.id, file: rel, detail: `Matched ${pat.id} in server code` });
      }
    }
  }

  return { passed: findings.length === 0, findings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rootDir = path.resolve(process.argv[2] || '.');
  runIpProtectionPreflight(rootDir)
    .then((result) => {
      if (result.passed) {
        console.log(`IP Protection Preflight PASSED (0 findings in ${rootDir})`);
        process.exit(0);
      }
      console.error(`IP Protection Preflight FAILED (${result.findings.length} finding(s)):`);
      for (const f of result.findings) {
        console.error(`  - [${f.rule}] ${f.file}: ${f.detail}`);
      }
      process.exit(1);
    })
    .catch((err) => {
      console.error('Preflight error:', err.message);
      process.exit(1);
    });
}
