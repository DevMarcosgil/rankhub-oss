#!/usr/bin/env node
/**
 * RankHub Pre-Launch Static Security Preflight Scanner (CI / Local Gate)
 */
import fs from 'node:fs';
import path from 'node:path';

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

export function scanRepository(repoRoot) {
  const findings = [];
  const rel = (p) => path.relative(repoRoot, p);

  for (const file of walkFiles(path.join(repoRoot, 'views'), ['.ejs'])) {
    const text = fs.readFileSync(file, 'utf8');
    const inlineMatches = text.match(/\bon(?:click|change|submit|load|error|input|keyup)\s*=/gi);
    if (inlineMatches) {
      findings.push({
        rule: 'CSP_INLINE_HANDLER',
        severity: 'medium',
        file: rel(file),
        detail: `Found ${inlineMatches.length} inline event handler(s): ${inlineMatches.slice(0, 3).join(', ')}`,
      });
    }
    const rawTags = [...text.matchAll(/<%-([\s\S]*?)%>/g)];
    for (const m of rawTags) {
      const expr = m[1].trim();
      if (/^(?:include\s*\(|icon\s*\(|body\b|hidden\b|JSON\.stringify\()/.test(expr)) continue;
      findings.push({
        rule: 'EJS_UNESCAPED_OUTPUT',
        severity: 'high',
        file: rel(file),
        detail: `Unescaped EJS expression: <%- ${expr.slice(0, 60)} %>`,
      });
    }
  }

  for (const file of walkFiles(path.join(repoRoot, 'src', 'routes'), ['.js'])) {
    const text = fs.readFileSync(file, 'utf8');
    if (/\bfetch\s*\(/.test(text) && !text.includes('safeFetchBuffer')) {
      findings.push({
        rule: 'RAW_OUTBOUND_FETCH',
        severity: 'high',
        file: rel(file),
        detail: 'Uses raw fetch() without ssrf-guard safeFetchBuffer.',
      });
    }
    if (text.includes('text/csv') && !/no-store/i.test(text) && !text.includes('sendSecureCsv')) {
      findings.push({
        rule: 'UNCACHED_CSV_EXPORT',
        severity: 'medium',
        file: rel(file),
        detail: 'Returns text/csv without Cache-Control: private, no-store.',
      });
    }
  }

  for (const file of walkFiles(path.join(repoRoot, 'migrations'), ['.sql'])) {
    const text = fs.readFileSync(file, 'utf8');
    if (/\bDROP\s+TABLE\b/i.test(text)) {
      findings.push({
        rule: 'MIGRATION_DROP_TABLE',
        severity: 'high',
        file: rel(file),
        detail: 'Migration contains forbidden DROP TABLE statement.',
      });
    }
    if (/\b(?:DEFAULT\s+CHARSET|COLLATE)\b/i.test(text)) {
      findings.push({
        rule: 'MIGRATION_CHARSET_CLAUSE',
        severity: 'low',
        file: rel(file),
        detail: 'Migration contains CHARSET/COLLATE clause (RankHub contract requires bare ENGINE=InnoDB;).',
      });
    }
  }

  const secretRx = /\b(?:sk_live_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9_-]{24,}|whsec_[A-Za-z0-9]{24,}|AIza[0-9A-Za-z_-]{35}|ghp_[A-Za-z0-9]{30,})\b/;
  for (const sub of ['src', 'public']) {
    for (const file of walkFiles(path.join(repoRoot, sub), ['.js', '.mjs', '.cjs'])) {
      const text = fs.readFileSync(file, 'utf8');
      if (secretRx.test(text)) {
        findings.push({
          rule: 'HARDCODED_SECRET_LITERAL',
          severity: 'critical',
          file: rel(file),
          detail: 'Potential live API key or secret literal detected.',
        });
      }
    }
  }

  return {
    ok: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length === 0,
    total: findings.length,
    findings,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = path.resolve(process.argv[2] || process.cwd());
  const report = scanRepository(target);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
