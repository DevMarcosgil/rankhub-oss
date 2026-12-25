// Tool handler registry. Each toolkit registers handlers under "<toolkit>/<slug>".
//
// A handler receives ctx = { req, user, workspace, project, projects, input, dfs, plan }
// and returns a view model the generic tool page renders:
//   {
//     state: 'ok' | 'empty' | 'needs' | 'error' | 'collecting',
//     message?: string,                       // shown for non-ok states
//     needs?: { what, envVar?, how? },        // for state 'needs'
//     kpis?: [{ label, value, sub? }],
//     charts?: [{ id, type, labels, datasets: [{ label, data }], note? }],
//     tables?: [{ title, columns: [{ key, label, align? }], rows: [{...}], note? }],
//     source?: { name, fetchedAt?, cost?, cached? },
//     computed?: string,                      // "How this is computed" drawer (plain text / minimal HTML)
//     view?: string,                          // optional custom EJS view under views/tools/
//     extra?: object,                         // passed to the custom view
//     actions?: [{ label, href, method? }],
//     tabs?: [{ key, label, count?, href? }],   // sub-tabs; active one = ctx.input.tab (first when empty)
//     verdict?: { label, tone: good|warn|bad|muted, why? },   // one-line diagnosis chip next to the title
//     flash?: string,                          // one-time notice (e.g. "12 keywords sent to tracking")
//   }
// Table extras: columns[].kind may be int|usd|pct|date|datetime|delta|chip|actions (rows carry r.actions
// = [{ label, href, method?, body? }]); columns[].hidden hides by default (Columns menu); table.totals
// = [{ label, value, kind }]; table.selectable = '<row key>' adds checkboxes + "Send to Position Tracking"
// and "Add to keyword list" bulk actions (POST /x/keywords/track, POST /x/lists/add).
// ctx.input also carries: range (1m|6m|1y|2y|all), tab, match, include, exclude, draft (POST body ok).
import { canonicalKey } from '../ia.js';

const handlers = new Map();

export function registerTool(key, handler, meta = {}) {
  handlers.set(canonicalKey(key), { handler, meta });
}

export function getTool(key) {
  return handlers.get(canonicalKey(key)) || null;
}

export function registeredKeys() {
  return [...handlers.keys()];
}

// Honest default for tools that have no handler yet. Never a fake number.
export function placeholder(tool, toolkit) {
  return {
    state: 'empty',
    message: `${tool.title} is wired but has no data lane yet. Source planned: ${tool.source || 'own data'}.`,
    computed: `This page will read from ${tool.source || 'our own data'} and show the fetched-at time next to every figure.`,
  };
}
