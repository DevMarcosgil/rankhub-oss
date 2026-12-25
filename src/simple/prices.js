// One decision for "may this viewer see per-click prices": Advanced mode or the workspace owner.
// Used by the price-hint partial (views) and by tool handlers that build price text. Spec 2026-10-04-simple-mode §2.
// Browser sessions and the iPhone app's device token (a person on a phone, not an integration) are gated by mode and role; API-key, MCP and internal callers always see prices.
// No auth at all (an anonymous view) never does.
export function showPrices(auth) {
  if (!auth) return false;
  if (auth.kind !== 'session' && auth.kind !== 'device') return true;
  return auth.user?.ui_mode === 'advanced' || auth.user?.role === 'owner';
}
// $0.02, $0.003, $0.12, $1.00: at most 4 decimals, trailing zeros trimmed to a floor of 2.
export function fmtUsd(v) {
  const r = Math.round(Number(v) * 10000) / 10000;
  const t = String(r);
  const dec = t.includes('.') ? t.split('.')[1].length : 0;
  return `$${r.toFixed(Math.max(2, dec))}`;
}
// ' (about $0.0600)'; perMonth: ' (about $0.0600 per run, about $0.2400 a month)'; prefix '+': ' (+ about $0.02)'.
// bare: no parentheses, for use inside a sentence: `${sep}about $0.0600` (sep defaults to a space).
// Every form returns '' when the viewer may not see prices or usd is missing.
export function priceHint(usd, auth, { perMonth = null, prefix = 'about', bare = false, sep = ' ' } = {}) {
  if (!showPrices(auth) || usd == null || Number.isNaN(Number(usd))) return '';
  const lead = prefix === '+' ? '+ about' : prefix;
  if (bare) return `${/\s$/.test(sep) ? sep : `${sep} `}${lead} ${fmtUsd(usd)}`;
  if (perMonth != null) return ` (${lead} ${fmtUsd(usd)} per run, ${lead} ${fmtUsd(perMonth)} a month)`;
  return ` (${lead} ${fmtUsd(usd)})`;
}
// A whole sentence fragment that exists only for viewers who may see prices (else `without`).
export function priceText(auth, withPrice, without = '') {
  return showPrices(auth) ? withPrice : without;
}
// A "How this is computed" note keeps its method for everyone; for viewers who may not see prices, the
// sentences (or ';' clauses) that quote a dollar figure are dropped instead of the whole note.
export function plainPrices(text, auth) {
  const s = String(text ?? '');
  if (showPrices(auth) || !/\$\d/.test(s)) return s;
  const hasPrice = (t) => /\$\d/.test(t);
  return s.split(/(?<=\.)\s+/).map((sentence) => {
    if (!hasPrice(sentence)) return sentence;
    const kept = sentence.split(/;\s*/).filter((c) => !hasPrice(c));
    if (!kept.length) return '';
    const out = kept.join('; ');
    return /[.!?]$/.test(out) ? out : `${out}.`;
  }).filter(Boolean).join(' ');
}
// A short message, flash or button label: the clause that quotes a price goes, the rest of the sentence stays.
// "Press Run to compare 3 domains (3 Labs calls, about $0.10)." -> "Press Run to compare 3 domains (3 Labs calls)."
// Whatever still quotes a dollar figure afterwards is dropped by the sentence rule of plainPrices.
export function stripPriceText(s) {
  let t = String(s ?? '');
  if (!/\$\d/.test(t)) return t;
  t = t.replace(/,?\s*(?:\+\s*)?(?:about|quoted|costs?|at|for)\s+\$[\d.,]*\d(?:\s*(?:each|a month|\/mo|per (?:run|call|day|keyword|month)))?/gi, '');
  t = t.replace(/\s*\(\s*\)/g, '');
  if (/\$\d/.test(t)) t = plainPrices(t, null);
  return t.trim();
}
// BUG-007: what a client-facing render (report share link, emailed report, report CSV/PDF) must never carry: our own
// data spend and workspace internals. A table or KPI marked internal: true goes, so does any table titled as spend,
// usage or background jobs (a handler that forgot the mark), and the footer API cost. Applied to every report widget
// whoever renders it (the live tool page keeps them for the owner). Spend KPIs and cost columns of SEO widgets are
// already gone by then (scrubPrices with no viewer); CRM and Jobs money is the client's business data and stays.
const INTERNAL_TITLE = /\b(data spend|spend by endpoint|usage ledger|api spend|background jobs)\b/i;
export function stripInternal(vm) {
  if (!vm || typeof vm !== 'object') return vm;
  const out = { ...vm };
  if (Array.isArray(out.kpis)) out.kpis = out.kpis.filter((k) => !(k && k.internal));
  if (Array.isArray(out.tables)) out.tables = out.tables.filter((t) => !(t && (t.internal || INTERNAL_TITLE.test(String(t.title || '')))));
  if (out.source && typeof out.source === 'object' && out.source.cost != null) out.source = { ...out.source, cost: null };
  return out;
}
// Our own spend and run prices, by label: KPIs and table columns that carry them. Market data (CPC, traffic
// cost, shopping prices) is the data a tool sells, not a price we charge, so it is not matched.
const SPEND_LABEL = /spend|spent|^cost$|^quoted$|^per run$|^per month$|^scheduled per month$|^plan cap$/i;
// The safety net behind every tool page, report widget and JSON reply of a browser session: for a viewer who may
// not see prices, spend KPIs and cost columns go, the footer cost goes, and price clauses leave messages and
// button labels. Handlers still gate their own text at the source; this catches what a handler forgot.
export function scrubPrices(vm, auth) {
  if (!vm || typeof vm !== 'object' || showPrices(auth)) return vm;
  if (vm.source && typeof vm.source === 'object' && vm.source.cost != null) vm.source = { ...vm.source, cost: null };
  if (Array.isArray(vm.kpis)) vm.kpis = vm.kpis.filter((k) => !(k && SPEND_LABEL.test(String(k.label || '').trim())));
  if (Array.isArray(vm.tables)) {
    vm.tables = vm.tables.map((t) => {
      if (!t || typeof t !== 'object') return t;
      if (typeof t.note === 'string' && /\$\d/.test(t.note)) t = { ...t, note: stripPriceText(t.note) };
      if (!Array.isArray(t.columns)) return t;
      const drop = t.columns.filter((c) => c && c.kind === 'usd' && SPEND_LABEL.test(String(c.label || '').trim())).map((c) => c.key);
      if (!drop.length) return t;
      const rows = Array.isArray(t.rows) ? t.rows.map((r) => { if (!r || typeof r !== 'object') return r; const o = { ...r }; for (const k of drop) delete o[k]; return o; }) : t.rows;
      return { ...t, columns: t.columns.filter((c) => !drop.includes(c.key)), rows };
    });
  }
  for (const k of ['message', 'flash', 'note']) if (typeof vm[k] === 'string') vm[k] = stripPriceText(vm[k]);
  if (typeof vm.computed === 'string') vm.computed = plainPrices(vm.computed, auth);
  if (Array.isArray(vm.actions)) vm.actions = vm.actions.map((a) => (a && typeof a.label === 'string' ? { ...a, label: stripPriceText(a.label) } : a));
  return vm;
}
