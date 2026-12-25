// scripts/gates/rules/migrations.mjs - one file per migration number; migrations after the cut are additive only
// (AGENTS.md rule 11: they run on deploy against live data).
import { stripSqlComments } from '../schema.mjs';

const DESTRUCTIVE = /\b(DROP\s+TABLE|DROP\s+COLUMN|RENAME\s+(?:TABLE|COLUMN|TO)|MODIFY\s+COLUMN|CHANGE\s+COLUMN|TRUNCATE)\b/gi;

export default function migrations(facts) {
  const out = [];
  const byNum = new Map();
  for (const m of facts.migrations) {
    const num = m.name.slice(0, 3);
    byNum.set(num, [...(byNum.get(num) || []), m.name]);
  }
  for (const [num, names] of [...byNum].sort()) {
    if (names.length < 2) continue;
    out.push({ rule: 'migrations', file: `migrations/${names[0]}`, line: 0, key: `migrations|dup|${num}`,
      msg: `migration number ${num} is used by ${names.join(', ')}`, fix: 'take the next free number in your lane (docs/MAP.md)' });
  }
  for (const m of facts.migrations) {
    if (m.name.slice(0, 3) <= facts.cut) continue;
    const kinds = new Set([...stripSqlComments(m.sql).matchAll(DESTRUCTIVE)].map((x) => x[1].toUpperCase().replace(/\s+/g, ' ')));
    for (const k of [...kinds].sort()) {
      out.push({ rule: 'migrations', file: `migrations/${m.name}`, line: 0, key: `migrations|destructive|${m.name}|${k}`,
        msg: `${k} in a migration that runs against live data`, fix: 'make it additive: add a new column or table and backfill' });
    }
  }
  return out;
}
