// Website Builder WB-2 — structured edits + the Agentic Editor chat brain
// (pure module: no DB, no I/O — unit-testable). The chat panel and the
// harness sites/apply_edit tool both land here: a plain-language request or
// a structured op list becomes ops applied to the snapshot JSON, and the
// store snapshots the result as a new site_versions row (spec §3.2).
//
// GUARDRAILS (spec §3.2): the chat interpreter never invents prices,
// warranties, review text or dates. "Add my reviews" only adds a reviews
// section when the caller supplies REAL review items in ctx.reviews;
// otherwise it answers honestly and changes nothing. Destructive asks
// (delete a page, start over) return needsConfirm instead of ops.

const clone = (x) => JSON.parse(JSON.stringify(x));

export function shade(hex, pct) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  const amt = Math.round(2.55 * pct);
  const r = Math.min(255, Math.max(0, (num >> 16) + amt));
  const g = Math.min(255, Math.max(0, ((num >> 8) & 0xff) + amt));
  const b = Math.min(255, Math.max(0, (num & 0xff) + amt));
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

const COLORS = {
  navy: '#0b1f3a', blue: '#1d4ed8', 'dark blue': '#0b1f3a', amber: '#f5a623', orange: '#e86a2c',
  green: '#1e7a46', 'dark green': '#123c2b', teal: '#0f5e6b', red: '#b3352c', burgundy: '#6d1f2c',
  black: '#17171a', charcoal: '#26262b', white: '#f7f6f2', cream: '#f3ead8', purple: '#5b3a8e', gold: '#c9a227',
};

function findPage(snap, slug) {
  const pages = snap.pages || [];
  return pages.find((p) => p.slug === slug) || pages[0] || null;
}
function findSection(snap, { page: pageSlug, section_id, section_type }) {
  const pg = findPage(snap, pageSlug);
  if (!pg) return { pg: null, sec: null, idx: -1 };
  let idx = section_id ? pg.sections.findIndex((s) => s.id === section_id) : -1;
  if (idx < 0 && section_type) idx = pg.sections.findIndex((s) => s.type === section_type);
  return { pg, sec: idx >= 0 ? pg.sections[idx] : null, idx };
}

const SECTION_BUILDERS = {
  services: () => ({ type: 'services', props: { heading: 'Services', items: [] } }),
  features: () => ({ type: 'features', props: { heading: 'Why choose us', items: [] } }),
  faq: () => ({ type: 'faq', props: { heading: 'Questions, answered', items: [] } }),
  gallery: () => ({ type: 'gallery', props: { heading: 'Recent work', items: [] } }),
  testimonials: () => ({ type: 'testimonials', props: { heading: 'What customers say', source: 'snapshot', items: [] } }),
  pricing: () => ({ type: 'services', props: { heading: 'Pricing', items: [] } }),
  contact: () => ({ type: 'contact', props: { heading: 'Get in touch', form: true } }),
  cta: () => ({ type: 'cta', props: { heading: 'Ready when you are.', cta_text: 'Contact us', cta_href: '#contact' } }),
  about: () => ({ type: 'about', props: { heading: 'About us', body: '' } }),
};

// Apply structured ops to a snapshot. Returns { snapshot, summaries }.
// Throws Error with a plain message on an invalid op (nothing is applied
// by the caller in that case — the store only snapshots on success).
export function applyOps(input, ops = []) {
  const snap = clone(input);
  const summaries = [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') throw new Error('Invalid edit operation.');
    if (op.op === 'set_token') {
      const key = String(op.key || '');
      if (!/^(primary|accent|bg|surface|text|muted|fontDisplay|fontBody|radius)$/.test(key)) throw new Error(`Unknown style token: ${key}`);
      snap.tokens = { ...(snap.tokens || {}), [key]: String(op.value || '').slice(0, 200) };
      summaries.push(`Set ${key} to ${op.value}`);
    } else if (op.op === 'set_text') {
      const { pg, sec } = findSection(snap, op);
      if (!sec) throw new Error('That section is not on the page.');
      const field = String(op.field || 'heading');
      if (!/^(heading|subtext|body|cta_text)$/.test(field)) throw new Error(`Cannot edit field: ${field}`);
      sec.props = { ...(sec.props || {}), [field]: String(op.value || '').slice(0, 2000) };
      summaries.push(`Changed the ${sec.type} ${field} on ${pg.title}`);
    } else if (op.op === 'add_section') {
      const pg = findPage(snap, op.page);
      if (!pg) throw new Error('Page not found.');
      const build = SECTION_BUILDERS[String(op.section_type || '')];
      if (!build) throw new Error(`Unknown section type: ${op.section_type}`);
      const built = build();
      const fresh = { id: `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, ...built, props: { ...built.props, ...(op.props || {}) } };
      if (op.position === 'top') pg.sections.splice(pg.sections.length && pg.sections[0].type === 'hero' ? 1 : 0, 0, fresh);
      else pg.sections.push(fresh);
      summaries.push(`Added a ${fresh.type} section to ${pg.title}`);
    } else if (op.op === 'remove_section') {
      const { pg, sec, idx } = findSection(snap, op);
      if (!sec) throw new Error('That section is not on the page.');
      pg.sections.splice(idx, 1);
      summaries.push(`Removed the ${sec.type} section from ${pg.title}`);
    } else if (op.op === 'move_section') {
      const { pg, sec, idx } = findSection(snap, op);
      if (!sec) throw new Error('That section is not on the page.');
      const topIdx = pg.sections.length && pg.sections[0].type === 'hero' ? 1 : 0; // 'top' means right under the hero, never above it
      const to = op.dir === 'up' ? idx - 1 : op.dir === 'down' ? idx + 1 : op.position === 'top' ? topIdx : pg.sections.length - 1;
      if (to < 0 || to >= pg.sections.length) { summaries.push(`The ${sec.type} section is already at the ${op.dir === 'up' ? 'top' : 'bottom'}`); continue; }
      pg.sections.splice(idx, 1); pg.sections.splice(to, 0, sec);
      summaries.push(`Moved the ${sec.type} section ${op.position === 'top' ? 'to the top' : op.dir || ''} on ${pg.title}`.trim());
    } else if (op.op === 'set_business_name') {
      snap.businessName = String(op.value || '').slice(0, 160);
      summaries.push(`Set the business name to ${snap.businessName}`);
    } else {
      throw new Error(`Unknown edit op: ${op.op}`);
    }
  }
  return { snapshot: snap, summaries };
}

// Parse a plain-language chat message into { intent, ops, reply,
// needsConfirm }. intent: 'edit' | 'undo' | 'redo' | 'none'.
// ctx: { reviews: [{title, text}] } — REAL reviews only, supplied by caller.
export function chatEdit(snapshot, message, ctx = {}) {
  const raw = String(message || '').trim();
  const msg = raw.toLowerCase();
  if (!raw) return { intent: 'none', ops: [], reply: 'Tell me what to change — for example "make the hero darker", "add a services section", or "change the headline to …".' };
  if (/^(undo|undo that|revert|go back)\b/.test(msg)) return { intent: 'undo', ops: [], reply: '' };
  if (/^redo\b/.test(msg)) return { intent: 'redo', ops: [], reply: '' };
  if (/\b(delete|remove)\b.*\bpage\b/.test(msg) || /\b(start over|replace (the )?(whole )?site|delete (the )?site)\b/.test(msg)) {
    return { intent: 'none', ops: [], needsConfirm: true, reply: 'That would remove a whole page or the whole site — I won\'t do that from a quick chat line. Use the Advanced panel for page changes, or tell me exactly which page and confirm with "yes, delete it".' };
  }
  const ops = [];
  const notes = [];
  // Colors / shading
  const colorMatch = msg.match(/make (?:it|the site|the hero|the page|the theme|the colors?)? ?(?:color )?(navy|dark blue|blue|amber|orange|green|dark green|teal|red|burgundy|black|charcoal|white|cream|purple|gold)\b/);
  if (/\bhero\b.*\bdarker\b/.test(msg) || /^make (it|the site|the page) darker/.test(msg)) {
    ops.push({ op: 'set_token', key: 'primary', value: shade(snapshot.tokens?.primary || '#333333', -12) });
    notes.push('darkened the main color');
  } else if (/\bhero\b.*\blighter\b/.test(msg) || /^make (it|the site|the page) lighter/.test(msg)) {
    ops.push({ op: 'set_token', key: 'primary', value: shade(snapshot.tokens?.primary || '#333333', 12) });
    notes.push('lightened the main color');
  } else if (colorMatch) {
    ops.push({ op: 'set_token', key: 'primary', value: COLORS[colorMatch[1]] });
    notes.push(`changed the main color to ${colorMatch[1]}`);
  }
  const accentMatch = msg.match(/accent (?:color )?(?:to )?(navy|dark blue|blue|amber|orange|green|dark green|teal|red|burgundy|black|charcoal|white|cream|purple|gold)\b/);
  if (accentMatch) { ops.push({ op: 'set_token', key: 'accent', value: COLORS[accentMatch[1]] }); notes.push(`changed the accent color to ${accentMatch[1]}`); }
  // Headline
  const headMatch = raw.match(/(?:change|set|make)(?: the)? headline(?: to|:)\s*["“]?(.+?)["”]?$/i);
  if (headMatch) { ops.push({ op: 'set_text', section_type: 'hero', field: 'heading', value: headMatch[1].trim() }); notes.push('updated the headline'); }
  // Reviews — real items only, never invented
  if (/\b(add|show|put)\b.*\breviews?\b/.test(msg)) {
    const reviews = Array.isArray(ctx.reviews) ? ctx.reviews.filter((r) => r && r.text) : [];
    if (!reviews.length) {
      return { intent: 'none', ops: [], reply: 'I don\'t have any real reviews on file for this project yet, and I won\'t make any up. Once reviews are connected (Google reviews or job reviews in RankHub), say "add my reviews" again and I\'ll place them.' };
    }
    ops.push({ op: 'add_section', section_type: 'testimonials', props: { heading: 'What customers say', source: 'snapshot', items: reviews.slice(0, 6).map((r) => ({ title: String(r.title || r.author || 'Customer').slice(0, 80), text: String(r.text).slice(0, 600) })) } });
    notes.push(`added ${Math.min(reviews.length, 6)} real review(s)`);
  }
  // Estimate / contact form placement
  if (/\b(add|put)\b.*\b(estimate form|contact form|form)\b/.test(msg)) { ops.push({ op: 'add_section', section_type: 'contact', props: { heading: 'Get your free estimate', form: true } }); notes.push('added the estimate form'); }
  else if (/\bmove\b.*\b(estimate form|contact form|form)\b.*\btop\b/.test(msg)) { ops.push({ op: 'move_section', section_type: 'contact', position: 'top' }); notes.push('moved the form toward the top'); }
  // Generic section adds
  const addMatch = msg.match(/\badd\b.*\b(services|features|faq|gallery|pricing|cta|about)(?: section)?\b/);
  if (addMatch && !ops.length) { ops.push({ op: 'add_section', section_type: addMatch[1] === 'pricing' ? 'pricing' : addMatch[1] }); notes.push(`added a ${addMatch[1]} section`); }
  // Generic section removes (non-destructive, single section)
  const rmMatch = msg.match(/\b(remove|delete|hide)\b.*\b(faq|gallery|services|features|pricing|about)(?: section)?\b/);
  if (rmMatch) { ops.push({ op: 'remove_section', section_type: rmMatch[2] }); notes.push(`removed the ${rmMatch[2]} section`); }
  if (!ops.length) {
    return { intent: 'none', ops: [], reply: 'I can do that kind of edit — try: "make the hero darker", "make it navy", "change the headline to …", "add a services section", "add the estimate form", "remove the FAQ", or "undo that". I work from your real project data and never invent prices, warranties or reviews.' };
  }
  return { intent: 'edit', ops, reply: `Done — ${notes.join(' and ')}. The preview shows the draft; nothing is live until you Publish.` };
}
