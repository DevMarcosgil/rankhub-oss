// scripts/gates/rules/books.mjs - posted Books lines are immutable; correct them with reversals (AGENTS.md rule 13).
import { extractQueries, normalize, hash12 } from '../sql.mjs';

const MUTATE_LINES = /\b(UPDATE|DELETE\s+FROM)\s+`?books_journal_lines\b/i;

export default function books(facts) {
  const out = [];
  for (const { file, text } of facts.srcFiles) {
    for (const { line, sql } of extractQueries(text)) {
      if (!MUTATE_LINES.test(sql)) continue;
      out.push({ rule: 'books', file, line, key: `books|${file}|books_journal_lines|${hash12(normalize(sql))}`,
        msg: 'changes books_journal_lines in place', fix: 'post a reversal entry (reversal_of_id) instead of UPDATE/DELETE' });
    }
  }
  return out;
}
