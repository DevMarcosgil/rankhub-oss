// GTM Executors Phase 4 — the Non-Blocking Stage Engine's pure rules
// (no DB, no I/O). Marcos's directive (Dec 23, 2026): an item that
// waits on an approval PARKS — the pipeline keeps working everything
// else. The store (src/gtm/stage-store.js) derives every item's stage
// from real rows with these rules on every read; nothing here is
// stored, so a stage can never disagree with the approvals queue or
// the checklist it was derived from. Design:
// docs/gtm-executors-phase4-design.md.

export const STAGE_STATES = ['ready', 'building', 'waiting-on-approval', 'blocked-on-dependency', 'done'];

// Cycle check over dependency edges [{ itemId, dependsOnId }] (an edge
// points from the dependent to its prerequisite). Returns the cycle as
// a closed path [a, b, …, a] or null. Iterative DFS with an explicit
// stack — the graph is one campaign's checklist, but the check must
// never recurse unbounded.
export function findCycle(edges) {
  const next = new Map();
  for (const e of edges || []) {
    const a = Number(e.itemId), b = Number(e.dependsOnId);
    if (!next.has(a)) next.set(a, []);
    next.get(a).push(b);
    if (!next.has(b)) next.set(b, []);
  }
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map([...next.keys()].map((k) => [k, WHITE]));
  for (const start of next.keys()) {
    if (color.get(start) !== WHITE) continue;
    const stack = [{ node: start, path: [start] }];
    color.set(start, GRAY);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const outs = next.get(top.node) || [];
      let descended = false;
      for (const m of outs) {
        if (color.get(m) === GRAY) {
          const at = top.path.indexOf(m);
          return [...top.path.slice(at), m];
        }
        if (color.get(m) === WHITE) {
          color.set(m, GRAY);
          stack.push({ node: m, path: [...top.path, m] });
          descended = true;
          break;
        }
      }
      if (!descended) { color.set(top.node, BLACK); stack.pop(); }
    }
  }
  return null;
}

// One item's stage, from the facts the store loaded about it. The
// priority order is the spec's: done outranks everything; an unmet
// dependency blocks (its approvals, if any, wait behind the block);
// pending approvals park; an in-flight run is building; otherwise
// the item is ready for the scheduler.
export function deriveStage({ done = false, unmetDeps = 0, pendingApprovals = 0, inFlight = false } = {}) {
  if (done) return 'done';
  if (Number(unmetDeps) > 0) return 'blocked-on-dependency';
  if (Number(pendingApprovals) > 0) return 'waiting-on-approval';
  if (inFlight) return 'building';
  return 'ready';
}

// The scheduler's pick: the first item on the board (the store hands
// the board in deterministic order — campaign, layer, sort, id) that
// is both ready and workable. Parked and blocked items are passed
// over, never treated as a stop. Null when nothing is workable —
// the caller reports the counts; an idle pipeline is not an error.
export function pickNextReady(items) {
  for (const it of items || []) {
    if (it && it.stage === 'ready' && it.workable) return it;
  }
  return null;
}

export function queueCounts(items) {
  const counts = { ready: 0, building: 0, 'waiting-on-approval': 0, 'blocked-on-dependency': 0, done: 0 };
  for (const it of items || []) if (it && counts[it.stage] != null) counts[it.stage] += 1;
  return counts;
}

// The owner-queue headline, in the spec's own shape:
// "N items building, M parked on you".
export function queueLine(counts) {
  const b = Number(counts?.building) || 0;
  const p = Number(counts?.['waiting-on-approval']) || 0;
  return `${b} ${b === 1 ? 'item' : 'items'} building, ${p} parked on you`;
}

// Compact human age for a parked item: minutes under an hour, then
// "2h 15m", then "1d 2h". Negative clock skew reads as 0m.
export function ageLabel(ms) {
  const totalMin = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  if (totalMin < 60) return `${totalMin}m`;
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}
