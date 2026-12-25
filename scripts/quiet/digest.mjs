// scripts/quiet/digest.mjs - shrink node:test output to what an agent needs.
// Order: summary counts, crash causes (errors outside any failure block), then failure blocks,
// each capped, until the budget runs out, then a count of the failures left in the full log.
// Handles both reporters: TAP (`not ok`, `# fail`) and spec (`✖ failing tests:`, `ℹ fail`).
const INTERNAL = /\bnode:[a-z_]+[/:]/;
const SUMMARY = /^[#ℹ] (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;
const ERRORISH = /\b[A-Z][A-Za-z]*Error\b|\bE[A-Z]{4,}\b|Cannot find module/;
const YAML_NOISE = /^\s+(duration_ms|type|failureType|exitCode|signal|stack):/;

function tapBlocks(lines) {
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*not ok\b/.test(lines[i])) continue;
    const block = [lines[i]];
    for (let j = i + 1; j < lines.length && !/^\s*(not )?ok\b|^\s*# Subtest|^\s*1\.\.\d|^# (tests|pass)\b/.test(lines[j]); j++) {
      if (!YAML_NOISE.test(lines[j])) block.push(lines[j]);
    }
    blocks.push(block.join('\n'));
  }
  return blocks;
}

function specBlocks(lines) {
  const start = lines.findIndex((l) => /^✖ failing tests:/.test(l));
  if (start < 0) return [];
  const blocks = [];
  for (const l of lines.slice(start + 1)) {
    if (/^test at /.test(l) || !blocks.length) blocks.push([]);
    blocks[blocks.length - 1].push(l);
  }
  return blocks.map((b) => b.join('\n').trim()).filter(Boolean);
}

export function digest(text, { cap = 4000, perFailure = 900 } = {}) {
  const lines = text.split(/\r?\n/).filter((l) => !INTERNAL.test(l));
  const summary = lines.filter((l) => SUMMARY.test(l));
  const spec = specBlocks(lines);
  const blocks = spec.length ? spec : tapBlocks(lines);
  const inBlocks = blocks.join('\n');
  const errors = [...new Set(lines.filter((l) => ERRORISH.test(l)).map((l) => l.replace(/^#\s?/, '').trim()))]
    .filter((l) => !inBlocks.includes(l)).slice(0, 6);

  if (!summary.length && !blocks.length && !errors.length) return lines.slice(-15).join('\n').slice(-cap);

  let out = summary.join('\n');
  if (errors.length) out += '\n--- errors ---\n' + errors.join('\n');
  let shown = 0;
  for (const b of blocks) {
    const piece = '\n---\n' + (b.length > perFailure ? b.slice(0, perFailure) + ' [...]' : b);
    if (out.length + piece.length > cap - 60) break;
    out += piece;
    shown++;
  }
  if (shown < blocks.length) out += `\n[+${blocks.length - shown} more failures in the full log]`;
  return out.slice(0, cap);
}
