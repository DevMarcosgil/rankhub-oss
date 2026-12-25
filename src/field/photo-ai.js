// Photo AI (lane 6): captions, summaries, daily log, progress recap, walkthrough note, assistant answers,
// translations. Every function is async, takes scope = { workspaceId, projectId, userId? } and an options object that
// may carry `deps = { store, client }` (tests inject both; defaults load lazily so this module imports before lane 1).
//   client.messages({ system, messages, tools, maxTokens }) -> { content, text, usage: { input, output }, model, stopReason }
// Vision input is always the thumbnail (readThumb), never an original. At most 50 photos per call.
// Spend is logged by the client (photo-ai-client.js) through the same reserveSpend/settleSpend ledger as
// src/integrations/claude.js. When the key, the prices or the Run action is missing, every function returns the
// honest `{ state: 'needs', needs: {...} }` instead of throwing and writes nothing.
import { CrmError } from '../crm/store.js';
import { PHOTO_AI_MODEL, IMAGE_TOKENS, asNeeds, createClient } from './photo-ai-client.js';
import { isConfigured } from '../integrations/claude.js';
import { aiPrices } from '../config.js';

export const MAX_PHOTOS = 50;
const TOOL_LOOP_MAX = 6;

const fail = (status, code, message) => { const e = new CrmError(status, message || code); e.code = code; return e; };

// ---- deps -----------------------------------------------------------------------------------------------------
let defaultStore;
async function loadStore() {
  if (defaultStore) return defaultStore;
  const parts = [];
  for (const f of ['./photos.js', './photo-reports.js']) {
    try { parts.push(await import(f)); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
  }
  if (!parts.length) throw fail(501, 'photo_store_missing', 'The photo store (src/field/photos.js) is not installed yet.');
  defaultStore = Object.assign({}, ...parts);
  return defaultStore;
}
async function resolveDeps(deps = {}) {
  return { store: deps.store || await loadStore(), client: deps.client || createClient() };
}

// Wraps a public function: needs-states come back as data, everything else propagates.
function guarded(fn) {
  return async (scope, opts = {}) => {
    try { return await fn(scope, opts, await resolveDeps(opts.deps ?? { store: opts.store, client: opts.client })); }
    catch (e) { const n = asNeeds(e); if (n) return n; throw e; }
  };
}

// ---- helpers ----------------------------------------------------------------------------------------------------
const dayOf = (v) => { if (!v) return 'unknown'; if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10); const d = new Date(v); return Number.isNaN(d.getTime()) ? 'unknown' : d.toISOString().slice(0, 10); };
const jobLabel = (p) => p.job_code || p.job_id || 'no job';

function addUsage(total, res) {
  total.input += res.usage?.input || 0;
  total.output += res.usage?.output || 0;
  total.model = res.model || total.model;
  return res;
}
const newUsage = () => ({ input: 0, output: 0, model: PHOTO_AI_MODEL });

async function ask(client, total, req) { return addUsage(total, await client.messages(req)); }

function photoLine(p) {
  return `Photo ${p.id} | job ${jobLabel(p)} | stage ${p.stage || 'other'} | ${dayOf(p.taken_at)}${p.caption ? ` | caption: ${p.caption}` : ' | no caption'}`;
}

// One text line per photo followed by its thumbnail. A missing thumb degrades to text only; it never sends an original.
async function photoContent(store, scope, photos) {
  const blocks = [];
  for (const p of photos) {
    blocks.push({ type: 'text', text: photoLine(p) });
    try {
      const t = await store.readThumb(scope, p.id);
      if (t?.buffer?.length) blocks.push({ type: 'image', source: { type: 'base64', media_type: t.mime || 'image/jpeg', data: Buffer.from(t.buffer).toString('base64') } });
    } catch { /* caption-only for this photo */ }
  }
  return blocks;
}

function checkCount(ids) {
  if (!Array.isArray(ids) || !ids.length) throw fail(400, 'no_photos', 'Pick at least one photo.');
  if (ids.length > MAX_PHOTOS) throw fail(400, 'too_many_photos', `At most ${MAX_PHOTOS} photos per AI call (got ${ids.length}).`);
}

async function loadPhotos(store, scope, ids) {
  const out = [];
  for (const id of ids) {
    const p = await store.readPhoto(scope, id);
    if (!p) throw fail(404, 'photo_not_found', `Photo ${id} not found.`);
    out.push(p);
  }
  return out;
}

const cleanCaption = (t) => String(t || '').replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').slice(0, 500);

async function saveReport(store, scope, usage, row) {
  return store.createReport(scope, { status: 'draft', created_by: scope.userId ?? null, ...row, ai_model: usage.model, ai_input_tokens: usage.input, ai_output_tokens: usage.output });
}

const SYSTEM_BASE = 'You write for a one-man roofing and repair company. Be plain, concrete and short. Describe only what the photos and notes show; never invent measurements, prices, names, dates or damage that is not visible or written down. If something is unclear, say it is unclear.';

// ---- public functions ---------------------------------------------------------------------------------------------
export const captionPhoto = guarded(async (scope, { photo_id }, { store, client }) => {
  const photo = await store.readPhoto(scope, photo_id);
  if (!photo) throw fail(404, 'photo_not_found', `Photo ${photo_id} not found.`);
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nWrite ONE caption for a job photo: at most 140 characters, plain sentence, what is visible (area, material, condition). No hashtags, no quotes.`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, [photo]), { type: 'text', text: 'Caption this photo.' }] }],
    maxTokens: MAX_TOKENS.caption,
  });
  const caption = cleanCaption(res.text);
  if (!caption) throw fail(502, 'empty_ai_reply', 'The model returned no caption.');
  await store.updatePhoto(scope, { id: photo.id, revision: photo.revision, caption, caption_source: 'ai' });
  return { caption, usage };
});

// "Copy text" on the photo page (integration 2026-10-04): reads the text visible in a photo (signs, labels,
// wrappers, permit cards) from its thumbnail. Writes nothing; the page shows the text to copy. Same metered client
// and needs-states as every other function here. Thumbnails are small, so tiny print may come back [unreadable].
export const extractText = guarded(async (scope, { photo_id }, { store, client }) => {
  const photo = await store.readPhoto(scope, photo_id);
  if (!photo) throw fail(404, 'photo_not_found', `Photo ${photo_id} not found.`);
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: 'You transcribe text visible in a job photo. Output only the text you can actually read, one line per line of text, in reading order. Do not describe the photo and do not guess unreadable characters (write [unreadable]). If there is no readable text, output exactly: NO TEXT',
    messages: [{ role: 'user', content: [...await photoContent(store, scope, [photo]), { type: 'text', text: 'Transcribe the text in this photo.' }] }],
    maxTokens: MAX_TOKENS.copy_text,
  });
  const raw = String(res.text || '').trim();
  const text = /^NO TEXT\.?$/i.test(raw) ? '' : raw.slice(0, 4000);
  return { text, found: !!text, usage };
});

// Books PR 5 receipts: read one purchase receipt from its thumbnail into a fixed tool schema. Writes nothing; the Books
// receipt card shows the fields for a person to correct and Confirm (src/books/receipts.js). A figure that does not
// read cleanly comes back empty, never rounded or guessed.
export const RECEIPT_TOOL = {
  name: 'receipt',
  description: 'The figures printed on one purchase receipt. Use an empty string for anything not printed or not readable.',
  input_schema: { type: 'object', properties: {
    vendor: { type: 'string', description: 'Store or supplier name as printed' },
    date: { type: 'string', description: 'Purchase date as YYYY-MM-DD' },
    total: { type: 'string', description: 'Grand total as printed: digits and at most two decimals' },
    method: { type: 'string', enum: ['card', 'cash', 'check', 'bank', 'other', ''] },
    tax: { type: 'string', description: 'Sales tax as printed: digits and at most two decimals' },
  }, required: ['vendor', 'date', 'total', 'method', 'tax'] },
};
const receiptCents = (v) => {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  const c = Number(w) * 100 + Number((f + '00').slice(0, 2));
  return Number.isSafeInteger(c) ? c : null;
};
const receiptDate = (v) => { const s = String(v ?? '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s ? s : ''; };
export function cleanReceipt(input = {}) {
  const method = String(input.method ?? '').trim().toLowerCase();
  return {
    vendor: String(input.vendor ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
    date: (() => { try { return receiptDate(input.date); } catch { return ''; } })(),
    total_cents: receiptCents(input.total),
    method: ['card', 'cash', 'check', 'bank', 'other'].includes(method) ? method : '',
    tax_cents: receiptCents(input.tax),
  };
}
export const readReceipt = guarded(async (scope, { photo_id }, { store, client }) => {
  const photo = await store.readPhoto(scope, photo_id);
  if (!photo) throw fail(404, 'photo_not_found', `Photo ${photo_id} not found.`);
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: 'You read one purchase receipt from a photo. Report only what is printed. Call the receipt tool exactly once. A value you cannot read is an empty string; never estimate a number.',
    messages: [{ role: 'user', content: [...await photoContent(store, scope, [photo]), { type: 'text', text: 'Read this receipt.' }] }],
    tools: [RECEIPT_TOOL],
    maxTokens: MAX_TOKENS.receipt,
  });
  const call = (res.content || []).find((b) => b.type === 'tool_use' && b.name === 'receipt');
  if (!call) throw fail(502, 'empty_ai_reply', 'The model did not read the receipt.');
  return { fields: cleanReceipt(call.input), usage };
});

// ---- cost shown before every Run (r6 photoai, 2026-10-05) ----
// The output caps each function sends (maxTokens) and the same conservative input estimate the client reserves
// (bytes of text + IMAGE_TOKENS per thumbnail + 1,024), priced by aiPrices(PHOTO_AI_MODEL) (src/config.js: per-model
// defaults, AI_INPUT/OUTPUT_USD_PER_MILLION override). The figure is an
// upper bound: the ledger reserves it and settles the real usage after the reply.
export const MAX_TOKENS = { caption: 200, copy_text: 800, summary: 1200, daily_log: 1500, progress_recap: 1500, walkthrough: 2000, translate: 1500, receipt: 400 };
const PROMPT_OVERHEAD = 1800; // system prompt + brand rules + per-photo text lines, in bytes (rounded up)
export function aiRates(model = PHOTO_AI_MODEL) {
  return aiPrices(model);
}
// { kind, photos, input_tokens, output_tokens, usd (null when prices are unset) }
export function estimateCost(kind, { photos = 0, textChars = 0 } = {}) {
  if (!Object.hasOwn(MAX_TOKENS, kind)) throw fail(400, 'bad_request', `Unknown AI action ${kind}.`);
  const n = Math.max(0, Math.min(MAX_PHOTOS, Number(photos) || 0));
  const input = PROMPT_OVERHEAD + Math.max(0, Number(textChars) || 0) + n * (IMAGE_TOKENS + 120) + 1024;
  const output = MAX_TOKENS[kind];
  const r = aiRates();
  return { kind, photos: n, input_tokens: input, output_tokens: output, usd: r ? (input * r.input + output * r.output) / 1e6 : null };
}
// Dollars for a finished run's reported usage, or null when prices or usage are missing. Priced by the model the run
// reports (usage.model) when that has a price, else by the Photo AI model the request named.
export function usageCost(usage) {
  const r = (usage?.model && aiRates(usage.model)) || aiRates();
  if (!r || !usage || !Number.isFinite(Number(usage.input)) || !Number.isFinite(Number(usage.output))) return null;
  return (Number(usage.input) * r.input + Number(usage.output) * r.output) / 1e6;
}
export const fmtUsd = v => (v == null ? '' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);

// Whether the photo page may offer an AI button: the key and the model prices (the Run action is the POST itself).
// null when ready, else the same honest needs block every function here returns.
// model: the model the caller's calls use (Photo AI: PHOTO_AI_MODEL; Field chat passes config.anthropicModel).
export function aiReadiness(model = PHOTO_AI_MODEL) {
  if (!isConfigured()) return asNeeds({ code: 'needs_credentials', message: 'Claude is not configured (ANTHROPIC_API_KEY).' });
  if (!aiPrices(model)) return asNeeds({ code: 'pricing_required', message: 'Set the current model input/output prices before enabling AI runs.' });
  return null;
}

export const summarizePhotos = guarded(async (scope, { photo_ids }, { store, client }) => {
  checkCount(photo_ids);
  const photos = await loadPhotos(store, scope, photo_ids);
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nSummarize this set of job photos in Markdown: a one-paragraph overview, then bullets for what each stage shows, then a short "Open questions" list if anything is unclear. Cite photos as [photo:ID].`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, photos), { type: 'text', text: `Summarize these ${photos.length} photos.` }] }],
    maxTokens: MAX_TOKENS.summary,
  });
  return { summary_md: res.text, usage };
});

export const dailyLog = guarded(async (scope, { job_id, for_date }, { store, client }) => {
  if (!job_id || !for_date) throw fail(400, 'bad_request', 'job_id and for_date are required.');
  const { items } = await store.listPhotos(scope, { job_id, from: for_date, to: for_date, limit: MAX_PHOTOS });
  if (!items?.length) throw fail(404, 'no_photos', `No photos for job ${job_id} on ${for_date}.`);
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nWrite a daily log in Markdown with exactly these sections: "## Work done", "## Next steps", "## To-dos" (checkbox list). Base it on the photos and their captions only.`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, items), { type: 'text', text: `Daily log for job ${job_id}, ${for_date}.` }] }],
    maxTokens: MAX_TOKENS.daily_log,
  });
  return saveReport(store, scope, usage, { job_id, kind: 'daily_log', title: `Daily log ${for_date}`, for_date, body_md: res.text, photo_ids: items.map((p) => p.id) });
});

export const progressRecap = guarded(async (scope, { job_id, from, to }, { store, client }) => {
  if (!job_id || !from || !to) throw fail(400, 'bad_request', 'job_id, from and to are required.');
  const { items, next } = await store.listPhotos(scope, { job_id, from, to, limit: MAX_PHOTOS });
  if (!items?.length) throw fail(404, 'no_photos', `No photos for job ${job_id} from ${from} to ${to}.`);
  const truncated = !!next;
  const byDay = new Map();
  for (const p of items) { const d = dayOf(p.taken_at); (byDay.get(d) || byDay.set(d, []).get(d)).push(p); }
  const days = [...byDay.keys()].sort();
  const timeline = days.map((d) => { const ps = byDay.get(d); const stages = [...new Set(ps.map((p) => p.stage || 'other'))].join(', '); return `- **${d}**: ${ps.length} photo${ps.length === 1 ? '' : 's'} (${stages})`; }).join('\n');
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nWrite a short progress recap for the customer in Markdown: where the job started, what changed over the period, where it stands now. Do not state dates or facts that are not in the input.`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, items), { type: 'text', text: `Progress recap for job ${job_id}, ${from} to ${to}. Days with photos:\n${timeline}` }] }],
    maxTokens: MAX_TOKENS.progress_recap,
  });
  const note = truncated ? `

_Note: this recap covers the newest ${items.length} photos only; more exist in this date range._` : '';
  const body = `## Timeline
${timeline}

## Summary
${res.text}${note}`;
  return saveReport(store, scope, usage, { job_id, kind: 'progress_recap', title: `Progress recap ${from} to ${to}`, for_date: null, body_md: body, photo_ids: items.map((p) => p.id) });
});

const tMs = (v) => { if (v == null) return null; if (typeof v === 'number') return v; const n = new Date(v).getTime(); return Number.isNaN(n) ? null : n; };

// transcript: string, or [{ at: ms|ISO, text }] from the on-device recorder. With timestamps each photo is
// attached to the nearest transcript segment; a plain string gets the photos listed in shot order.
export const walkthroughNote = guarded(async (scope, { job_id, transcript, photo_ids }, { store, client }) => {
  if (!job_id) throw fail(400, 'bad_request', 'job_id is required.');
  const ids = photo_ids || [];
  if (ids.length > MAX_PHOTOS) throw fail(400, 'too_many_photos', `At most ${MAX_PHOTOS} photos per AI call (got ${ids.length}).`);
  const segments = Array.isArray(transcript) ? transcript.map((s) => ({ at: tMs(s.at), text: String(s.text || '') })) : [{ at: null, text: String(transcript || '') }];
  if (!segments.some((s) => s.text.trim())) throw fail(400, 'empty_transcript', 'The transcript is empty.');
  const photos = (await loadPhotos(store, scope, ids)).sort((a, b) => (tMs(a.taken_at) ?? 0) - (tMs(b.taken_at) ?? 0));
  const attached = segments.map(() => []);
  const timed = segments.every((s) => s.at != null);
  for (const p of photos) {
    const pt = tMs(p.taken_at);
    let best = attached.length - 1;
    if (timed && pt != null) { let d = Infinity; segments.forEach((s, i) => { if (Math.abs(s.at - pt) < d) { d = Math.abs(s.at - pt); best = i; } }); }
    attached[best].push(p);
  }
  const text = segments.map((s, i) => `Segment ${i + 1}: ${s.text}\nPhotos for this segment: ${attached[i].map((p) => p.id).join(', ') || 'none'}`).join('\n\n');
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nTurn a spoken walkthrough transcript into an organized job note in Markdown: group into sections with ## headings (for example Roof, Gutters, Interior, Concerns, Next steps). Keep the speaker's facts and nothing else. Place each photo marker [photo:ID] in the section its segment belongs to.`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, photos), { type: 'text', text: `Job ${job_id} walkthrough transcript, in order:\n\n${text}` }] }],
    maxTokens: MAX_TOKENS.walkthrough,
  });
  return saveReport(store, scope, usage, { job_id, kind: 'walkthrough', title: 'Walkthrough note', for_date: null, body_md: res.text, photo_ids: photos.map((p) => p.id) });
});

export const translate = guarded(async (scope, { text, to }, { client }) => {
  if (!['es', 'en'].includes(to)) throw fail(400, 'bad_request', "to must be 'es' or 'en'.");
  if (!String(text || '').trim()) throw fail(400, 'bad_request', 'Nothing to translate.');
  if (String(text).length > 5000) throw fail(400, 'too_long', 'Text is over 5,000 characters.');
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `Translate the user's message into ${to === 'es' ? 'Spanish' : 'English'}. Return only the translation: no notes, no quotes. Keep names, numbers, job IDs and @mentions exactly as written.`,
    messages: [{ role: 'user', content: String(text) }],
    maxTokens: MAX_TOKENS.translate,
  });
  return { text: res.text, usage };
});

// ---- Assistant -------------------------------------------------------------------------------------------------
export const TOOL_DEFS = [
  { name: 'list_photos', description: 'List photos in this project, newest first. Filters are optional. Returns id, job, stage, date, caption, tags.',
    input_schema: { type: 'object', properties: { job_id: { type: 'string' }, stage: { type: 'string', enum: ['before', 'during', 'after', 'damage', 'materials', 'other'] }, tag: { type: 'string' }, from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' }, q: { type: 'string' }, limit: { type: 'integer', maximum: 50 } } } },
  { name: 'tag_photos', description: 'Add (or remove) tags on photos. Give tag_ids, or tags by name.',
    input_schema: { type: 'object', properties: { photo_ids: { type: 'array', items: { type: 'string' } }, tag_ids: { type: 'array', items: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' } }, remove: { type: 'boolean' } }, required: ['photo_ids'] } },
  { name: 'jobs_without_recent_photos', description: 'Jobs with no photo in the last N days.', input_schema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90 } } } },
  { name: 'create_daily_log', description: 'Draft an AI daily log report for one job and one day from that day\'s photos.', input_schema: { type: 'object', properties: { job_id: { type: 'string' }, for_date: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['job_id', 'for_date'] } },
];

const slim = (p) => ({ id: p.id, job_id: p.job_id, job_code: p.job_code, stage: p.stage, taken_at: p.taken_at, caption: p.caption, tags: p.tags });

// Tool handlers. Each returns { result, ids: { photos: [], jobs: [] } } so citations can be checked against what was really read.
export function assistantTools(deps = {}) {
  const get = () => resolveDeps(deps);
  const handlers = {
    async list_photos(scope, input) {
      const { store } = await get();
      const { items } = await store.listPhotos(scope, { ...input, limit: Math.min(Number(input.limit) || 20, MAX_PHOTOS) });
      return { result: { photos: items.map(slim) }, ids: { photos: items.map((p) => String(p.id)), jobs: items.map((p) => p.job_id).filter(Boolean).map(String) } };
    },
    async tag_photos(scope, input) {
      const { store } = await get();
      const ids = input.photo_ids || [];
      if (!ids.length) throw fail(400, 'no_photos', 'No photos given.');
      if (ids.length > 200) throw fail(400, 'too_many_photos', 'At most 200 photos per tag call.');
      let tag_ids = input.tag_ids || [];
      if (!tag_ids.length && input.tags?.length) {
        if (!store.listTags || !store.upsertTag) throw fail(501, 'tags_by_name_unavailable', 'Give tag_ids; tag names cannot be resolved here.');
        const existing = await store.listTags(scope);
        for (const name of input.tags) {
          const hit = existing.find((t) => String(t.name).toLowerCase() === String(name).toLowerCase());
          tag_ids.push((hit || await store.upsertTag(scope, { name })).id);
        }
      }
      if (!tag_ids.length) throw fail(400, 'no_tags', 'No tags given.');
      await store.tagPhotos(scope, { ids, tag_ids, remove: !!input.remove });
      return { result: { ok: true, photos: ids.length, tag_ids, removed: !!input.remove }, ids: { photos: ids.map(String), jobs: [] } };
    },
    async jobs_without_recent_photos(scope, input) {
      const { store } = await get();
      const rows = await store.jobsWithoutRecentPhotos(scope, { days: Math.min(Number(input.days) || 7, 90) });
      return { result: { jobs: rows }, ids: { photos: [], jobs: rows.map((r) => r.job_id ?? r.id).filter(Boolean).map(String) } };
    },
    async create_daily_log(scope, input) {
      const d = await get();
      const row = await dailyLog(scope, { job_id: input.job_id, for_date: input.for_date, deps: d });
      if (row.state === 'needs') return { result: { state: 'needs', needs: row.needs, message: row.message }, ids: { photos: [], jobs: [] } };
      return { result: { report_id: row.id, kind: row.kind, title: row.title, body_md: row.body_md }, ids: { photos: (row.photo_ids || []).map(String), jobs: [String(input.job_id)] } };
    },
  };
  return { definitions: TOOL_DEFS, handlers };
}

const ASSISTANT_SYSTEM = `${SYSTEM_BASE}
You are the Field assistant for the photo library. Use the tools to look things up; never guess ids. You may list photos, tag photos, find jobs without recent photos, and draft a daily log.
You must refuse anything that sends a message (SMS, email, chat, customer notice) or spends money (orders, payments, ads, purchases): say you cannot do that here and what the person can do themselves. Do not call tools for refused requests.
Cite what you used inline as [photo:ID] or [job:ID], using only ids returned by tools.`;

export const assistantAnswer = guarded(async (scope, { question }, { store, client }) => {
  if (!String(question || '').trim()) throw fail(400, 'bad_request', 'Ask a question.');
  const { definitions, handlers } = assistantTools({ store, client });
  const usage = newUsage();
  const seen = { photos: new Set(), jobs: new Set() };
  const refused = [];
  const messages = [{ role: 'user', content: String(question) }];
  let res;
  for (let i = 0; i < TOOL_LOOP_MAX; i++) {
    res = await ask(client, usage, { system: ASSISTANT_SYSTEM, messages, tools: definitions, maxTokens: 1500 });
    const calls = (res.content || []).filter((b) => b.type === 'tool_use');
    if (!calls.length) break;
    messages.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const c of calls) {
      const h = Object.hasOwn(handlers, c.name) ? handlers[c.name] : null;
      if (!h) { refused.push(c.name); results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: `Refused: "${c.name}" is not available. This assistant cannot send messages or spend money.` }); continue; }
      try {
        const out = await h(scope, c.input || {});
        out.ids.photos.forEach((x) => seen.photos.add(x)); out.ids.jobs.forEach((x) => seen.jobs.add(x));
        results.push({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(out.result) });
      } catch (e) {
        if (asNeeds(e)) throw e;
        results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: `Error: ${e.message}` });
      }
    }
    messages.push({ role: 'user', content: results });
    res = null;
  }
  if (!res) throw fail(502, 'tool_loop_limit', `The assistant did not finish within ${TOOL_LOOP_MAX} steps.`);
  const answer_md = res.text;
  const citations = [];
  for (const m of answer_md.matchAll(/\[(photo|job):([^\]\s]+)\]/g)) {
    const [, kind, id] = m;
    if (kind === 'photo' && seen.photos.has(id) && !citations.some((c) => c.photo_id === id)) citations.push({ photo_id: id, href: `/field/photo?id=${encodeURIComponent(id)}` });
    if (kind === 'job' && seen.jobs.has(id) && !citations.some((c) => c.job_id === id)) citations.push({ job_id: id, href: `/field/photos?job=${encodeURIComponent(id)}` });
  }
  return { answer_md, citations, refused, usage };
});

// ---- r13-photos ----
// socialCaption   a social / Google post caption for picked job photos, in the project's brand voice, stating only the
//                 claims register facts (src/engines/brand-voice.js). The caller gates it with prePublishQA(ctx.project).
// recapParagraph  one plain paragraph for the daily photo recap, from the day's counts and captions (text only, no images).
// proposeItems    checklist items or to-dos proposed from a job's photos and notes, returned as a list for read-back cards;
//                 nothing is written here (the caller saves the proposal; a person confirms each item).
MAX_TOKENS.social = 400; MAX_TOKENS.recap = 400; MAX_TOKENS.proposals = 1200;
const CHANNEL_HINT = { facebook: 'a Facebook Page post', fb_group: 'a Facebook group post', instagram: 'an Instagram post (3 to 5 hashtags at the end, categorization only)', gbp: 'a Google Business Profile update (no phone number, no hard sell)' };
export const socialCaption = guarded(async (scope, { photos = [], voice = '', register = '', channel = 'facebook', place = '' }, { store, client }) => {
  if (!photos.length) throw fail(400, 'no_photos', 'Pick at least one photo.');
  if (photos.length > 4) throw fail(400, 'too_many_photos', 'At most 4 photos per post.');
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nWrite ${CHANNEL_HINT[channel] || CHANNEL_HINT.facebook} about the work these job photos show: 2 to 4 short sentences, what was done and why it matters to a homeowner. Never name the customer, never give a street address, never invent a price, date, warranty or statistic.${voice ? `\nBrand voice: ${voice}` : ''}${register ? `\n${register}` : ''}\nReturn only the post text.`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, photos), { type: 'text', text: `Write the post${place ? ` (service area: ${place})` : ''}.` }] }],
    maxTokens: MAX_TOKENS.social,
  });
  const text = String(res.text || '').replace(/^["'\s]+|["'\s]+$/g, '').slice(0, 2000);
  if (!text) throw fail(502, 'empty_ai_reply', 'The model returned no post text.');
  return { text, usage };
});
export const recapParagraph = guarded(async (scope, { day, counts = {}, lines = [], stale = 0 }, { client }) => {
  const usage = newUsage();
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nWrite ONE short paragraph (at most 80 words) summarizing a day of job photos for the business owner: which jobs moved, what stages were photographed, anything that looks unfinished. Use only the facts given. Plain text, no lists, no headings.`,
    messages: [{ role: 'user', content: `Day ${day}. Photos ${counts.photos || 0}, videos ${counts.videos || 0}, comments ${counts.comments || 0}. Jobs with no photo in 7 days: ${stale}.\nPhotos (job | stage | caption):\n${lines.slice(0, 200).join('\n') || '(none)'}` }],
    maxTokens: MAX_TOKENS.recap,
  });
  const text = String(res.text || '').trim().replace(/\s+/g, ' ').slice(0, 1200);
  if (!text) throw fail(502, 'empty_ai_reply', 'The model returned no paragraph.');
  return { text, usage };
});
export const PROPOSAL_KINDS = ['checklist', 'tasks'];
export function parseItems(text) {
  const raw = String(text || '');
  const m = raw.match(/\[[\s\S]*\]/);
  let list = null;
  if (m) { try { list = JSON.parse(m[0]); } catch { list = null; } }
  if (!Array.isArray(list)) list = raw.split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]|\d+[.)]|\[ ?\])\s*/, '').trim()).filter(Boolean);
  return list.map(v => (v && typeof v === 'object' ? String(v.text ?? v.title ?? '') : String(v))).map(v => v.replace(/\s+/g, ' ').trim().slice(0, 160)).filter(Boolean).slice(0, 15);
}
export const proposeItems = guarded(async (scope, { kind, photos = [], notes = [], job_label = '' }, { store, client }) => {
  if (!PROPOSAL_KINDS.includes(kind)) throw fail(400, 'bad_request', "kind must be 'checklist' or 'tasks'.");
  if (photos.length > MAX_PHOTOS) throw fail(400, 'too_many_photos', `At most ${MAX_PHOTOS} photos per AI call (got ${photos.length}).`);
  if (!photos.length && !notes.length) throw fail(400, 'no_input', 'This job has no photos or notes to read.');
  const usage = newUsage();
  const what = kind === 'checklist' ? 'checklist items a crew should tick off on this job (inspection or work steps)' : 'follow-up to-dos for the office or crew (each one action, starting with a verb)';
  const res = await ask(client, usage, {
    system: `${SYSTEM_BASE}\nPropose up to 10 ${what}, based only on what the photos and notes show. Each item at most 120 characters. Return ONLY a JSON array of strings.`,
    messages: [{ role: 'user', content: [...await photoContent(store, scope, photos), { type: 'text', text: `Job ${job_label}.\nNotes:\n${notes.slice(0, 40).join('\n') || '(none)'}` }] }],
    maxTokens: MAX_TOKENS.proposals,
  });
  const items = parseItems(res.text);
  if (!items.length) throw fail(502, 'empty_ai_reply', 'The model proposed nothing.');
  return { items, usage };
});
// ---- end r13-photos ----
