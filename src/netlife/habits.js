// Net Life — the forgiving streak state machine (brief §NL.2.6). States:
// done, frozen (a planned freeze — travel, illness, Sabbath — holds the
// chain and never counts against the person), skipped (named out loud, one
// tap, no reason demanded — recorded as data, holds the chain), missed
// (the day passed with none of the above — the chain breaks, and the
// previous best is surfaced next to the new start, never a zero of shame).
// Pure function over log rows: [{ log_date: 'YYYY-MM-DD', state }].

const HOLDING = new Set(['done', 'frozen', 'skipped']);

export function streak(logs, today) {
  const sorted = [...(logs || [])].sort((a, b) => String(a.log_date).localeCompare(String(b.log_date)));
  const runs = [];
  let current = 0;
  let prevDate = null;
  for (const log of sorted) {
    if (prevDate) {
      const gap = Math.round((Date.parse(log.log_date) - Date.parse(prevDate)) / 86400000);
      if (gap > 1) { // unlogged days are missed days
        if (current > 0) runs.push(current);
        current = 0;
      }
    }
    if (HOLDING.has(log.state)) current += 1;
    else { // missed (or any unknown state) breaks the chain
      if (current > 0) runs.push(current);
      current = 0;
    }
    prevDate = log.log_date;
  }
  const longest = Math.max(0, ...runs, current);
  const previousBest = runs.length ? Math.max(...runs) : (current === longest ? 0 : longest);
  return { current, longest, previous_best: previousBest, as_of: today || (sorted.length ? sorted[sorted.length - 1].log_date : null) };
}
