// r13-crm: the campaign builder's storage (BQ-19 / GHL #44) and the saved email templates library (GHL #45).
// crm_campaigns.blocks + crm_email_templates come from migration 131, crm_email_templates.category and the per-message
// body_html / link_urls / click_token from 136. Owner/admin only (the tool checks the role before any write here).
// NOTHING IS SENT: saving, editing, previewing and snapshotting never call the email transport.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import * as msg from './messaging.js';
import { listCustomValues, listFields, fieldValues, readSmartList } from './depth.js';
import { renderLinks } from './sites.js';
import { loadMergeContext } from './merge-w15.js';
import { newVault, fillTokens } from './merge-tokens.js'; // W1.5 D-A1-124
import { parseBlocks, readBlocks, blockFromForm, renderEmail, renderText, checkMergeFields, blockTexts, newClickToken, MAX_BLOCKS } from './email-builder.js';
import { defaultBrand } from './brand-boards.js'; // GHL lane 12 (296): the default brand board styles the email
import { tokenOf, emailImageUrl } from './countdown.js'; // GHL lane 12 (296): countdown timer blocks
import { spin, addUtm, parseUtm } from './email-rules.js'; // GHL lane 12 (294): spintax and UTM tags
import { fillJobTokens, jobFields, jobVars } from './job-merge.js'; // Roofr lane J: {{job.*}} and {{customer.*}}

export const CATEGORIES = ['Newsletter', 'Follow-up', 'Promotion', 'Announcement', 'Service agreement', 'Other', 'General', 'New leads', 'Proposals', 'Invoices', 'Events', 'Work orders', 'Change orders', 'Material orders'];
export const CONTENT_STYLES = { marketing: 'Marketing (logo and brand styling)', plain: 'Plain text (no logo, short and personal)' };
export const TEMPLATE_SORTS = { name_asc: 'Name A to Z', name_desc: 'Name Z to A', newest: 'Newest first', oldest: 'Oldest first', updated: 'Recently edited' };
const styleOf = (v) => (String(v || 'marketing') === 'plain' ? 'plain' : 'marketing');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Roofr lane J: the starter email library (data/email-template-starters.json); "Add" copies one into the account.
export const STARTERS = JSON.parse(fs.readFileSync(path.join(root, 'data/email-template-starters.json'), 'utf8')).templates;
const category = (v) => str(v, { max: 40, label: 'Category' });
const starter = (name) => [
  { type: 'heading', text: name, level: 1, align: 'left' },
  { type: 'text', text: 'Hi {{contact.first_name}},\n\nWrite your message here.', align: 'left' },
];

// ---------- merge fields ----------
// What {{...}} can be filled in this project (for the merge-field check and the editor's list).
export async function mergeCatalog(scope) {
  const [fields, values, links] = await Promise.all([
    listFields(scope, 'contact'),
    listCustomValues(scope),
    q('SELECT code, name FROM crm_trigger_links WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 200', [scope.workspaceId, scope.projectId]),
  ]);
  return { contactFields: fields.map(f => f.field_key || f.key).filter(Boolean), customValues: values.map(v => v.value_key), triggerLinks: links.map(l => l.code), links };
}
export async function checkBlocks(scope, blocks, subject = '') {
  return checkMergeFields([subject, ...blockTexts(blocks)], await mergeCatalog(scope));
}

// A per-contact merge function, loaded once per contact (the same fields renderMergeFields fills).
export async function mergerFor(scope, contactId, cache = {}, jobId = null, opts = {}) {
  const ctx = await loadMergeContext(scope, contactId, { ...opts, cache });
  let vars;
  return async (text) => {
    const vault = newVault();
    const template = vault.strip(text);
    const hasJobTokens = /\{\{\s*(job|customer)\./i.test(template);
    if (hasJobTokens && !vars) {
      const job = jobId ? await one('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]) : null;
      vars = await jobVars({ get: one, all: q }, scope, job, ctx.contact.name || '');
      if (jobId) ctx.job = jobFields(vars);
    }
    let filled = fillTokens(template, ctx, vault);
    if (hasJobTokens) filled = fillJobTokens(filled, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, vault.seal(v)])));
    if (/\{\{\s*link\./.test(filled)) filled = await renderLinks(scope, filled, contactId || null);
    return vault.unseal(filled);
  };
}

// ---------- campaigns (email, block built) ----------
async function lockCampaign(db, scope, id) {
  const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  return k;
}
export async function readCampaign(scope, id) {
  const k = await one('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  return { ...k, blocks_json: k.blocks, blocks: campaignBlocks(k) };
}
// A campaign saved before the builder (plain body, no blocks) opens in the builder as one text block holding its body,
// so the first edit keeps the message instead of replacing it.
export function campaignBlocks(k) {
  const blocks = readBlocks(k.blocks);
  if (!blocks.length && !k.blocks && k.channel === 'email' && String(k.body || '').trim()) return [{ type: 'text', text: String(k.body).slice(0, 5000), align: 'left' }];
  return blocks;
}
// New email campaign (blank starter, given blocks, or a template's blocks) or an update of a draft one.
export async function saveCampaignContent(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Campaign name' });
  const subject = str(input.subject, { max: 200, min: 1, label: 'Subject' });
  let blocks = null;
  if (input.blocks != null && input.blocks !== '') blocks = parseBlocks(input.blocks);
  if (!blocks && input.template_id) blocks = readBlocks((await readTemplate(scope, input.template_id)).blocks);
  if (input.campaign_id) {
    return tx(async (db) => {
      const k = await lockCampaign(db, scope, input.campaign_id);
      if (k.status !== 'draft') fail(409, 'A snapshotted campaign cannot be edited; copy it instead');
      if (k.channel !== 'email') fail(409, 'Only email campaigns use the block builder');
      const listId = input.list_id === undefined ? k.list_id : (input.list_id ? (await readSmartList(scope, input.list_id)).id : null);
      if (!blocks) { // details only: the content (blocks, or a pre-builder plain body) stays as it is
        await db.run('UPDATE crm_campaigns SET name=?, subject=?, list_id=? WHERE id=?', [name, subject, listId, k.id]);
        return { id: k.id, blocks: campaignBlocks(k).length };
      }
      await db.run('UPDATE crm_campaigns SET name=?, subject=?, list_id=?, blocks=?, body=? WHERE id=?', [name, subject, listId, JSON.stringify(blocks), renderText(blocks) || name, k.id]);
      return { id: k.id, blocks: blocks.length };
    });
  }
  const start = blocks || starter(name);
  const r = await msg.saveCampaign(scope, { name, channel: 'email', subject, body: renderText(start) || name, list_id: input.list_id || '' });
  await q('UPDATE crm_campaigns SET blocks=? WHERE id=? AND workspace_id=?', [JSON.stringify(start), r.id, scope.workspaceId]);
  return { id: r.id, blocks: start.length };
}

// The block list of a campaign or a template, edited one step at a time by the no-JavaScript editor.
async function editBlocks(scope, input, mutate) {
  const kind = input.target === 'template' ? 'template' : 'campaign';
  return tx(async (db) => {
    let row; let blocks;
    if (kind === 'template') {
      row = await db.get('SELECT * FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
      if (!row) fail(404, 'Template not found');
    } else {
      row = await lockCampaign(db, scope, input.campaign_id);
      if (row.status !== 'draft') fail(409, 'A snapshotted campaign cannot be edited; copy it instead');
      if (row.channel !== 'email') fail(409, 'Only email campaigns use the block builder');
    }
    blocks = kind === 'campaign' ? campaignBlocks(row) : readBlocks(row.blocks);
    const next = mutate(blocks.slice());
    if (next.length > MAX_BLOCKS) fail(400, `Use up to ${MAX_BLOCKS} blocks`);
    const json = JSON.stringify(next);
    if (kind === 'template') await db.run('UPDATE crm_email_templates SET blocks=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [json, row.id]);
    else await db.run('UPDATE crm_campaigns SET blocks=?, body=? WHERE id=?', [json, renderText(next) || row.name, row.id]);
    return { id: row.id, target: kind, blocks: next.length };
  });
}
const at = (blocks, v) => { const i = Number(v); if (!Number.isInteger(i) || i < 0 || i >= blocks.length) fail(400, 'Block not found'); return i; };
export const addBlock = (scope, input) => editBlocks(scope, input, (b) => {
  const blk = blockFromForm(input);
  const pos = input.position === '' || input.position == null ? b.length : Math.max(0, Math.min(b.length, Number(input.position) || 0));
  b.splice(pos, 0, blk); return b;
});
export const updateBlock = (scope, input) => editBlocks(scope, input, (b) => { const i = at(b, input.index); b[i] = blockFromForm({ ...input, block_type: b[i].type, index: i }); return b; });
export const removeBlock = (scope, input) => editBlocks(scope, input, (b) => { b.splice(at(b, input.index), 1); return b; });
export const moveBlock = (scope, input) => editBlocks(scope, input, (b) => { const i = at(b, input.index); const j = i + (input.dir === 'up' ? -1 : 1); if (j >= 0 && j < b.length) [b[i], b[j]] = [b[j], b[i]]; return b; });
export const setBlocks = (scope, input) => editBlocks(scope, input, () => parseBlocks(input.blocks));

// Preview HTML: merge fields filled for one sample contact (or left visible), links NOT rewritten, no send.
export async function previewEmail(scope, { blocks, subject, contactId = null }) {
  const merge = contactId ? await mergerFor(scope, contactId) : async (t) => t;
  const countdown = async (id) => { const tk = await tokenOf(scope, id); return tk ? emailImageUrl(tk, null) : ''; };
  const { html, links } = await renderEmail(blocks, { subject, merge, footer: 'Unsubscribe link added here when the email is sent.', brand: await defaultBrand(scope), countdown });
  return { html, links, subject: await merge(subject || ''), check: await checkBlocks(scope, blocks, subject || '') };
}

// After msg.snapshotCampaign: each draft gets its own rendered HTML (merge fields filled, escaped) whose http(s) links
// point at /k/<click_token>/<n>; link_urls keeps the real addresses (the only places the redirect goes). Idempotent.
export async function attachRendered(scope, campaignId) {
  const k = await readCampaign(scope, campaignId);
  if (k.channel !== 'email' || !readBlocks(k.blocks_json).length) return { rendered: 0 }; // a pre-builder plain campaign keeps the jn107 text path
  const rows = await q(`SELECT m.id, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.channel='email' AND m.direction='outbound' AND m.body_html IS NULL`, [k.id, scope.workspaceId, scope.projectId]);
  const cache = {}; let n = 0;
  const brand = await defaultBrand(scope);
  const utm = parseUtm(k.utm_json || '');
  const timerTokens = new Map();
  const timerToken = async (id) => { if (!timerTokens.has(id)) timerTokens.set(id, await tokenOf(scope, id)); return timerTokens.get(id); };
  for (const r of rows) {
    const token = newClickToken();
    const merge = await mergerFor(scope, r.contact_id, cache);
    const blocks = Number(k.spintax) ? spinBlocks(k.blocks, `c${k.id}:${r.contact_id}`) : k.blocks;
    const countdown = async (id) => { const tk = await timerToken(id); return tk ? emailImageUrl(tk, token) : ''; }; // the message's own token is the viewer key
    const { html, links } = await renderEmail(blocks, { subject: k.subject, merge, link: (_u, i) => `${config.appUrl}/k/${token}/${i}`, brand, countdown });
    const u = await q('UPDATE crm_messages SET body_html=?, link_urls=?, click_token=? WHERE id=? AND body_html IS NULL', [html, JSON.stringify(links.map((l) => addUtm(l, utm))), token, r.id]);
    n += u.affectedRows;
  }
  return { rendered: n };
}

// {a|b} groups in the text parts of each block, chosen per recipient (same seed, same words).
function spinBlocks(blocks, seed) {
  return blocks.map((b, i) => {
    const o = { ...b };
    for (const key of ['text', 'label', 'alt', 'html']) if (typeof o[key] === 'string') o[key] = spin(o[key], `${seed}:${i}:${key}`);
    return o;
  });
}

// Opens and clicks for a campaign. Sending is off, so only drafts exist; the numbers count what really happened to them.
export async function campaignStats(scope, campaignId) {
  const r = await one(`SELECT COUNT(*) AS drafts, COALESCE(SUM(status='sent'),0) AS sent, COALESCE(SUM(open_count>0),0) AS opened,
    COALESCE(SUM(click_count),0) AS clicks, COALESCE(SUM(click_count>0),0) AS clickers, COALESCE(SUM(click_token IS NOT NULL),0) AS tracked
    FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND project_id=?`, [idOf(campaignId, 'Campaign'), scope.workspaceId, scope.projectId]);
  const num = (v) => Number(v || 0);
  return { messages: num(r?.drafts), sent: num(r?.sent), opened: num(r?.opened), clicks: num(r?.clicks), clickers: num(r?.clickers), tracked: num(r?.tracked) };
}

// ---------- templates ----------
const SORT_SQL = { name_asc: 'name, id', name_desc: 'name DESC, id DESC', newest: 'created_at DESC, id DESC', oldest: 'created_at, id', updated: 'updated_at DESC, id DESC' };
// Roofr lane J: search (name or subject), category and sort. An unknown sort falls back to name A to Z.
export async function listTemplates(scope, { category: cat = '', search = '', sort = '' } = {}) {
  const term = String(search || '').trim().slice(0, 60);
  const like = `%${term.replace(/[\%_]/g, (c) => `\${c}`)}%`;
  const rows = await q(`SELECT id, name, category, subject, content_style, blocks, revision, created_by, created_at, updated_at FROM crm_email_templates
    WHERE workspace_id=? AND project_id=?${cat ? ' AND category=?' : ''}${term ? ' AND (name LIKE ? OR subject LIKE ?)' : ''} ORDER BY ${SORT_SQL[sort] || SORT_SQL.name_asc} LIMIT 300`,
  [scope.workspaceId, scope.projectId, ...(cat ? [cat] : []), ...(term ? [like, like] : [])]);
  return rows.map(r => ({ ...r, block_count: readBlocks(r.blocks).length, blocks: undefined }));
}
export async function readTemplate(scope, id) {
  const t = await one('SELECT * FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  return t;
}
export async function saveTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const subject = str(input.subject, { max: 200, label: 'Subject' });
  const cat = category(input.category);
  const style = styleOf(input.content_style);
  let blocks;
  if (input.blocks != null && input.blocks !== '') blocks = parseBlocks(input.blocks);
  else if (input.from_campaign_id) blocks = (await readCampaign(scope, input.from_campaign_id)).blocks;
  if (input.template_id) {
    return tx(async (db) => {
      const t = await db.get('SELECT * FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
      if (!t) fail(404, 'Template not found');
      await db.run('UPDATE crm_email_templates SET name=?, subject=?, category=?, content_style=?, blocks=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, subject, cat, style, blocks ? JSON.stringify(blocks) : t.blocks, t.id, scope.workspaceId, scope.projectId]);
      return { id: t.id };
    });
  }
  const json = JSON.stringify(blocks || starter(name));
  const r = await q('INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, content_style, blocks, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, subject, cat, style, json, scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email_template.created',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, name]);
  return { id: Number(r.insertId) };
}
export async function duplicateTemplate(scope, input) {
  const t = await readTemplate(scope, input.template_id);
  const name = `Copy of ${t.name}`.slice(0, 120);
  const r = await q('INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, content_style, blocks, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, t.subject, t.category || '', styleOf(t.content_style), t.blocks, scope.userId ?? null]);
  return { id: Number(r.insertId), name };
}
export async function deleteTemplate(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the delete');
  return tx(async (db) => {
    const t = await db.get('SELECT * FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template not found');
    await db.run('DELETE FROM crm_email_templates WHERE id=?', [t.id]);
    await activity(db, scope, 'email_template.deleted', t.id, t.name);
    return { deleted: true, id: Number(t.id) };
  });
}
// Start a campaign from a template: its blocks and subject are copied (later edits to the template do not change it).
export async function campaignFromTemplate(scope, input) {
  const t = await readTemplate(scope, input.template_id);
  const name = str(input.name || t.name, { max: 120, min: 1, label: 'Campaign name' });
  return saveCampaignContent(scope, { name, subject: input.subject || t.subject || t.name, list_id: input.list_id || '', blocks: t.blocks });
}

// ---------- starter library and preview (Roofr lane J) ----------
export const listStarters = () => STARTERS.map((t) => ({ key: t.key, name: t.name, category: t.category, subject: t.subject, content_style: styleOf(t.style) }));
// "Add template": copies one starter into the account as an ordinary, editable template. Adding the same starter twice makes a second copy.
export async function addStarterTemplate(scope, input = {}) {
  const t = STARTERS.find((x) => x.key === String(input.key || ''));
  if (!t) fail(404, 'Starter template not found');
  const r = await q('INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, content_style, blocks, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, t.name, t.subject, t.category, styleOf(t.style), JSON.stringify(t.blocks), scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email_template.created',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, `Starter: ${t.name}`.slice(0, 200)]);
  return { id: Number(r.insertId), name: t.name };
}
// The template as the customer would see it, merged for one customer and job. Nothing is sent or stored.
export async function previewTemplate(scope, input = {}) {
  const t = await readTemplate(scope, input.template_id);
  const merge = await mergerFor(scope, input.contact_id ? idOf(input.contact_id, 'Contact') : null, {}, input.job_id ? idOf(input.job_id, 'Job') : null);
  const style = styleOf(t.content_style);
  const brand = style === 'plain' ? null : await defaultBrand(scope);
  const { html } = await renderEmail(readBlocks(t.blocks), { subject: t.subject, merge, brand, style });
  return { subject: await merge(t.subject || ''), html, content_style: style };
}

// W2.3 GHL-291: the block library puts a saved block at the end of a campaign or a template.
export const appendRawBlock = (scope, input, block) => editBlocks(scope, input, (b) => [...b, block]);
