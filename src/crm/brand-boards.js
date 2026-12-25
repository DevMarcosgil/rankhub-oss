// GHL parity lane 12 (2026-10-19, migration 296), Brand boards: design kits (logo, colours, fonts, button shape) and the
// project brand voice. The default active board styles every email built in RankHub (button colour and shape, font, logo
// at the top); the voice is what AI drafts are told to follow. Own words and layout; nothing here sends or publishes.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { safeUrl } from './email-builder.js';
import { assertManager } from './access-w15.js'; // W1.6

export const COLOR_KEYS = ['primary', 'secondary', 'accent', 'text', 'background'];
export const COLOR_LABELS = { primary: 'Primary (buttons)', secondary: 'Secondary', accent: 'Accent', text: 'Text', background: 'Background' };
export const STATUSES = ['draft', 'active', 'archived'];
const HEX = /^#[0-9a-f]{6}$/i;
const FONT = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
const parseObj = (s) => { try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };

// Form input to the stored shape. A colour left empty is simply not set.
export function normalizeBoard(input) {
  const title = str(input.title, { max: 120, min: 1, label: 'Title' });
  const colors = {};
  for (const k of COLOR_KEYS) {
    const raw = input[`color_${k}`] ?? input.colors?.[k];
    if (raw == null || String(raw).trim() === '') continue;
    const v = String(raw).trim();
    if (!HEX.test(v)) fail(400, `${COLOR_LABELS[k]} must be a colour like #1f2937`);
    colors[k] = v.toLowerCase();
  }
  // W1.6 D-A1-157: up to six extra brand colours, shared by every builder.
  const customRaw = input.custom_colors ?? input.colors?.custom ?? '';
  const customList = (Array.isArray(customRaw) ? customRaw : String(customRaw).split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (customList.length > 6) fail(400, 'Use up to six extra colours');
  for (const c of customList) if (!HEX.test(c)) fail(400, `Extra colour ${c.slice(0, 12)} must look like #1f2937`);
  if (customList.length) colors.custom = customList.map((c) => c.toLowerCase());
  const fonts = {};
  for (const k of ['heading', 'body']) {
    const raw = input[`font_${k}`] ?? input.fonts?.[k];
    if (raw == null || String(raw).trim() === '') continue;
    const v = String(raw).trim();
    if (!FONT.test(v)) fail(400, `The ${k} font can use letters, numbers, spaces, - and _ only`);
    fonts[k] = v;
  }
  // W2.3 GHL-320: up to three more fonts beside the heading and body font (five in all), comma or line separated.
  const extraRaw = input.font_extra ?? input.fonts?.extra ?? '';
  const extraList = (Array.isArray(extraRaw) ? extraRaw : String(extraRaw).split(/[,\n;]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (extraList.length > 3) fail(400, 'Use up to five fonts in all: heading, body and three more');
  for (const f of extraList) if (!FONT.test(f)) fail(400, `The font ${f.slice(0, 20)} can use letters, numbers, spaces, - and _ only`);
  if (extraList.length) fonts.extra = extraList;
  const logo2Raw = String(input.logo2_url ?? '').trim();
  const logo2 = logo2Raw ? safeUrl(logo2Raw) : '';
  if (logo2Raw && !logo2) fail(400, 'The second logo address must start with https:// or http://');
  const logoRaw = String(input.logo_url ?? '').trim();
  const logo = logoRaw ? safeUrl(logoRaw) : '';
  if (logoRaw && !logo) fail(400, 'The logo address must start with https:// or http://');
  const radius = input.button_radius === undefined || input.button_radius === '' ? 6 : Number(input.button_radius);
  if (!Number.isInteger(radius) || radius < 0 || radius > 24) fail(400, 'Button corner radius is 0 to 24');
  const status = STATUSES.includes(input.status) ? input.status : 'draft';
  return { title, colors, fonts, logo2_url: logo2.slice(0, 500), logo_url: logo.slice(0, 500), logo_alt: str(input.logo_alt, { max: 120, label: 'Logo description' }), button_radius: radius, status };
}
export const boardOut = (r) => ({
  id: Number(r.id), title: r.title, status: r.status, isDefault: !!Number(r.is_default),
  logo: { url: r.logo_url || '', alt: r.logo_alt || '' }, logo2: r.logo2_url || '', colors: parseObj(r.colors), fonts: parseObj(r.fonts), buttonRadius: Number(r.button_radius),
  createdAt: r.created_at ? new Date(r.created_at).toISOString() : null, updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
});

export async function listBoards(scope, { includeArchived = true } = {}) {
  const rows = await q(`SELECT * FROM crm_brand_boards WHERE workspace_id=? AND project_id=?${includeArchived ? '' : " AND status<>'archived'"} ORDER BY is_default DESC, updated_at DESC, id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
  return rows.map(boardOut);
}
export async function readBoard(scope, id) {
  const r = await one('SELECT * FROM crm_brand_boards WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Brand board'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Brand board not found');
  return boardOut(r);
}
export async function saveBoard(scope, input) {
  const b = normalizeBoard(input);
  return tx(async (db) => {
    if (input.board_id) {
      const cur = await db.get('SELECT * FROM crm_brand_boards WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.board_id, 'Brand board'), scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Brand board not found');
      const keepDefault = Number(cur.is_default) === 1 && b.status === 'active' ? 1 : 0; // only an active board can be the default
      await db.run('UPDATE crm_brand_boards SET title=?, status=?, is_default=?, logo_url=?, logo2_url=?, logo_alt=?, colors=?, fonts=?, button_radius=? WHERE id=? AND workspace_id=?',
        [b.title, b.status, keepDefault, b.logo_url, b.logo2_url, b.logo_alt, JSON.stringify(b.colors), JSON.stringify(b.fonts), b.button_radius, cur.id, scope.workspaceId]);
      await activity(db, scope, 'brand_board.updated', cur.id, b.title);
      return { id: Number(cur.id) };
    }
    const r = await db.run('INSERT INTO crm_brand_boards (workspace_id, project_id, title, status, logo_url, logo2_url, logo_alt, colors, fonts, button_radius, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, b.title, b.status, b.logo_url, b.logo2_url, b.logo_alt, JSON.stringify(b.colors), JSON.stringify(b.fonts), b.button_radius, scope.userId ?? null]);
    await activity(db, scope, 'brand_board.created', r.insertId, b.title);
    return { id: Number(r.insertId) };
  });
}
// The board emails use. It must be active.
export async function setDefaultBoard(scope, input) {
  return tx(async (db) => {
    const cur = await db.get('SELECT * FROM crm_brand_boards WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.board_id, 'Brand board'), scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Brand board not found');
    if (cur.status !== 'active') fail(409, 'Make the board active before using it for emails');
    await db.run('UPDATE crm_brand_boards SET is_default=0 WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    await db.run('UPDATE crm_brand_boards SET is_default=1 WHERE id=? AND workspace_id=?', [cur.id, scope.workspaceId]);
    await activity(db, scope, 'brand_board.default', cur.id, cur.title);
    return { id: Number(cur.id), default: true };
  });
}
export async function setBoardStatus(scope, input) {
  const status = STATUSES.includes(input.status) ? input.status : fail(400, 'Status is draft, active or archived');
  return tx(async (db) => {
    const cur = await db.get('SELECT * FROM crm_brand_boards WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.board_id, 'Brand board'), scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Brand board not found');
    await db.run('UPDATE crm_brand_boards SET status=?, is_default=IF(?=\'active\', is_default, 0) WHERE id=? AND workspace_id=?', [status, status, cur.id, scope.workspaceId]);
    await activity(db, scope, 'brand_board.status', cur.id, `${cur.title}: ${status}`);
    return { id: Number(cur.id), status };
  });
}
export async function deleteBoard(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the delete');
  const r = await q('DELETE FROM crm_brand_boards WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.board_id, 'Brand board'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Brand board not found');
  return { deleted: true };
}
// What the email renderer needs, or null when the project has no default board.
export async function defaultBrand(scope) {
  const r = await one("SELECT * FROM crm_brand_boards WHERE workspace_id=? AND project_id=? AND is_default=1 AND status='active' LIMIT 1", [scope.workspaceId, scope.projectId]);
  if (!r) return null;
  const colors = parseObj(r.colors); const fonts = parseObj(r.fonts);
  return { primary: HEX.test(colors.primary || '') ? colors.primary : '', font: FONT.test(fonts.body || '') ? fonts.body : '', radius: Number(r.button_radius), logo_url: r.logo_url || '', logo_alt: r.logo_alt || '' };
}

// ---------------------------------------------------------------- brand voice (one per project)
export async function readVoice(scope) {
  const v = await one('SELECT tone, audience, use_words, avoid_words, notes, sample_text, sample_url, updated_at FROM crm_brand_voice WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return v ? { ...v, sample_text: v.sample_text || '', sample_url: v.sample_url || '' } : { tone: '', audience: '', use_words: '', avoid_words: '', notes: '', sample_text: '', sample_url: '', updated_at: null };
}
export async function saveVoice(scope, input) {
  const v = {
    tone: str(input.tone, { max: 200, label: 'Tone' }), audience: str(input.audience, { max: 300, label: 'Audience' }),
    use_words: str(input.use_words, { max: 500, label: 'Words to use' }), avoid_words: str(input.avoid_words, { max: 500, label: 'Words to avoid' }), notes: str(input.notes, { max: 1000, label: 'Notes' }),
  };
  await q(`INSERT INTO crm_brand_voice (workspace_id, project_id, tone, audience, use_words, avoid_words, notes, updated_by) VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE tone=VALUES(tone), audience=VALUES(audience), use_words=VALUES(use_words), avoid_words=VALUES(avoid_words), notes=VALUES(notes), updated_by=VALUES(updated_by)`,
  [scope.workspaceId, scope.projectId, v.tone, v.audience, v.use_words, v.avoid_words, v.notes, scope.userId ?? null]);
  return { saved: true };
}
// The voice as lines for an AI prompt ('' when nothing is set).
export function voicePrompt(v) {
  const lines = [];
  if (v.tone) lines.push(`Tone: ${v.tone}`); if (v.audience) lines.push(`Audience: ${v.audience}`);
  if (v.use_words) lines.push(`Words to use: ${v.use_words}`); if (v.avoid_words) lines.push(`Never use these words: ${v.avoid_words}`); if (v.notes) lines.push(`Notes: ${v.notes}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- W1.6 D-A1-156 voice from a pasted text or a web address (no AI)
// The sample is read with plain counting: sentence length, contractions, exclamation marks and questions, and the words the writer repeats.
// It fills the tone and the words to use when they are empty (or all of them when replace is on) and the text and address are kept with the voice.
const FILLER = new Set(('a an and are as at be been but by for from has have he her his how i if in into is it its of on or our so than that the their them then there these they this to us was we were what when where which who why will with you your not no can do does did just more most also about all any each very would could should my me').split(' '));
export function analyzeSample(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const sentences = clean.split(/(?<=[.!?])\s+/).filter((x) => x.trim().length > 1);
  const words = clean.toLowerCase().match(/[a-z][a-z'-]{1,}/g) || [];
  const counts = new Map();
  for (const w of words) if (!FILLER.has(w) && w.length > 3) counts.set(w, (counts.get(w) || 0) + 1);
  const top = [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12).map(([w]) => w);
  const avg = sentences.length ? Math.round((words.length / sentences.length) * 10) / 10 : 0;
  const contractions = (clean.match(/\w+'(?:s|t|re|ve|ll|d|m)/gi) || []).length;
  const bangs = (clean.match(/!/g) || []).length;
  const questions = (clean.match(/\?/g) || []).length;
  const traits = [avg && avg <= 14 ? 'short sentences' : avg >= 22 ? 'long, detailed sentences' : 'medium-length sentences', contractions >= 2 ? 'uses contractions (conversational)' : 'no contractions (formal)', bangs >= 3 ? 'enthusiastic (many exclamation marks)' : bangs === 0 ? 'calm (no exclamation marks)' : 'measured', questions >= 2 ? 'asks the reader questions' : null].filter(Boolean);
  return { word_count: words.length, sentence_count: sentences.length, avg_sentence_words: avg, contractions, exclamations: bangs, questions, top_words: top, tone: traits.join(', ').slice(0, 200) };
}
export async function buildVoice(scope, input, { fetchPage: fetcher = null } = {}) {
  await assertManager(scope, 'build the brand voice');
  const url = String(input.sample_url || '').trim();
  let text = String(input.sample_text || '').trim();
  let from = 'text';
  if (url) {
    if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 500) fail(400, 'The address must start with https:// or http://');
    if (!text) {
      const mod = await import('../engines/content-text.js');
      let page;
      try { page = await (fetcher || mod.fetchPage)(url); } catch (e) { fail(502, `That page could not be read (${String(e.message || e).slice(0, 120)}). Paste the text instead.`); }
      text = mod.htmlToText(page.html).text; from = 'address';
    }
  }
  if (text.length > 30000) text = text.slice(0, 30000);
  const a = analyzeSample(text);
  if (a.word_count < 40) fail(400, 'Give at least 40 words of your own writing to learn the voice from.');
  const cur = await readVoice(scope);
  const replace = ['1', 'true', 'on', true].includes(input.replace);
  const next = { tone: replace || !cur.tone ? a.tone : cur.tone, use_words: replace || !cur.use_words ? a.top_words.join(', ').slice(0, 500) : cur.use_words };
  await q(`INSERT INTO crm_brand_voice (workspace_id, project_id, tone, audience, use_words, avoid_words, notes, sample_text, sample_url, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE tone=VALUES(tone), use_words=VALUES(use_words), sample_text=VALUES(sample_text), sample_url=VALUES(sample_url), updated_by=VALUES(updated_by)`,
  [scope.workspaceId, scope.projectId, next.tone, cur.audience, next.use_words, cur.avoid_words, cur.notes, text.slice(0, 8000), url || null, scope.userId ?? null]);
  return { saved: true, from, analysis: a, tone: next.tone, use_words: next.use_words };
}

// W1.6 D-A1-157: the default board as validated values for the form, survey and quiz pages and their builders. Every value is checked again here
// (a colour must be #rrggbb, a font a plain name, the logo a web address), so the page can print them with normal escaping.
export async function formBrand(workspaceId, projectId) {
  const r = await one("SELECT * FROM crm_brand_boards WHERE workspace_id=? AND project_id=? AND is_default=1 AND status='active' LIMIT 1", [workspaceId, projectId]);
  if (!r) return null;
  const colors = parseObj(r.colors); const fonts = parseObj(r.fonts);
  const hex = (v) => (HEX.test(v || '') ? v : '');
  return { title: r.title, primary: hex(colors.primary), secondary: hex(colors.secondary), accent: hex(colors.accent), text: hex(colors.text), background: hex(colors.background),
    custom: Array.isArray(colors.custom) ? colors.custom.filter((c) => HEX.test(c)).slice(0, 6) : [], font: FONT.test(fonts.body || '') ? fonts.body : '', heading_font: FONT.test(fonts.heading || '') ? fonts.heading : '',
    radius: Number.isInteger(Number(r.button_radius)) ? Number(r.button_radius) : 6, logo_url: r.logo_url ? (safeUrl(r.logo_url) || '') : '', logo_alt: String(r.logo_alt || '').slice(0, 120) };
}
