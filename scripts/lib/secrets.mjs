// Loads ~/.openclaw/secrets.env into process.env for CLI scripts. Parsed line by line, never sourced,
// never printed. The last assignment of a name wins; RANKHUB_X overrides X. Values with spaces are kept
// whole (WP app passwords have spaces and no quotes).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function loadSecrets({ file = path.join(os.homedir(), '.openclaw', 'secrets.env'), names = null, override = false } = {}) {
  if (!fs.existsSync(file)) return { loaded: [], missingFile: true };
  const vals = new Map();
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'")) v = v.slice(1, -1);
    vals.set(m[1], v); // last wins
  }
  for (const [k, v] of [...vals]) if (k.startsWith('RANKHUB_') && k.length > 8) vals.set(k.slice(8), v);
  const loaded = [];
  for (const [k, v] of vals) {
    if (names && !names.includes(k)) continue;
    if (!override && process.env[k] !== undefined) continue;
    process.env[k] = v;
    loaded.push(k);
  }
  return { loaded };
}
