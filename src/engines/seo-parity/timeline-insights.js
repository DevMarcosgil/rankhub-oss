/**
 * M13 Cross-Module Timeline Events & Weekly "What Moved and Why" Facts Builder.
 * Builds a structured facts record first, then renders plain-language text from it
 * so every explanation is grounded in recorded events — never invented.
 */

export function filterEventsInWindow(events = [], centerDate, windowDays = 7, locationId = null) {
  const centerMs = new Date(centerDate).getTime();
  const spanMs = windowDays * 86400000;
  return events
    .filter((ev) => {
      if (locationId !== null && ev.location_id !== locationId) return false;
      const t = new Date(ev.event_at).getTime();
      return Number.isFinite(t) && Math.abs(t - centerMs) <= spanMs;
    })
    .sort((a, b) => new Date(a.event_at).getTime() - new Date(b.event_at).getTime());
}

/**
 * Builds the weekly facts payload combining rank movers, audit counts,
 * and nearby cross-module events (crawls, publishes, links, GBP, disavows).
 */
export function buildWeeklyInsightFacts({
  weekStart,
  rankMovers = [],
  events = [],
  windowDays = 7,
  topN = 5,
  locationId = null,
}) {
  const sortedUp = [...rankMovers]
    .filter((m) => Number.isFinite(m.delta) && m.delta < 0) // negative delta = moved closer to #1
    .sort((a, b) => a.delta - b.delta)
    .slice(0, topN);

  const sortedDown = [...rankMovers]
    .filter((m) => Number.isFinite(m.delta) && m.delta > 0)
    .sort((a, b) => b.delta - a.delta)
    .slice(0, topN);

  const nearbyEvents = filterEventsInWindow(events, weekStart, windowDays, locationId);

  const countsByKind = {};
  for (const ev of nearbyEvents) {
    countsByKind[ev.kind] = (countsByKind[ev.kind] || 0) + 1;
  }

  return {
    week_start: weekStart,
    location_id: locationId,
    counters: {
      improved: rankMovers.filter((m) => m.delta < 0).length,
      declined: rankMovers.filter((m) => m.delta > 0).length,
      unchanged: rankMovers.filter((m) => m.delta === 0).length,
      events_in_window: nearbyEvents.length,
      events_by_kind: countsByKind,
    },
    top_gainers: sortedUp,
    top_losers: sortedDown,
    nearby_events: nearbyEvents.map((e) => ({
      at: e.event_at,
      kind: e.kind,
      summary: e.summary,
      magnitude: e.magnitude ?? null,
    })),
  };
}

export function renderWeeklyInsightText(facts) {
  const c = facts.counters;
  const lines = [
    `Week of ${facts.week_start}: ${c.improved} keywords improved, ${c.declined} declined, ${c.unchanged} unchanged.`,
  ];

  if (facts.top_gainers.length) {
    const g = facts.top_gainers
      .map((m) => `"${m.keyword}" (#${m.prev_rank} -> #${m.curr_rank})`)
      .join(', ');
    lines.push(`Top gainers: ${g}.`);
  }

  if (facts.top_losers.length) {
    const l = facts.top_losers
      .map((m) => `"${m.keyword}" (#${m.prev_rank} -> #${m.curr_rank})`)
      .join(', ');
    lines.push(`Top drops: ${l}.`);
  }

  if (facts.nearby_events.length) {
    const evList = facts.nearby_events
      .slice(0, 5)
      .map((e) => `[${e.kind}] ${e.summary}`)
      .join('; ');
    lines.push(`Nearby site/local events: ${evList}.`);
  } else {
    lines.push('No recorded crawl, publish, link, or GBP events fell inside the window.');
  }

  return lines.join(' ');
}
