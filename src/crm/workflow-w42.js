// GHL parity W4.2: workflow actions on contacts and the CRM. src/crm/workflows.js imports this and registers what is exported here
// with the engine that already exists; there is no second engine.
//
//   new steps       add_internal_comment      a team-only comment on the contact's conversation, with @mentions (D-A3-053)
//                   add_affiliate_lead        make the contact a lead of an affiliate (D-A3-057)
//                   add_affiliate_manual_sale record a sale with revenue for an affiliate campaign (D-A3-058)
//                   whatsapp_window_check     branch on whether the 24-hour WhatsApp service window is open (D-A3-059)
//   changed steps   assign_to_user round-robin mode (GHL-518), find company / record "custom_record" (GHL-529)
//
// Every query carries workspace_id and project_id. Nothing here talks to a customer: a comment is internal, the affiliate steps write
// ledger rows a person still approves, and the window check only reads.
import { activity } from './store.js';
import { notifyMentions } from './notifications.js';
import { recordMentions } from './inbox-w21.js';

export const W42_STEP_TYPES = new Set(['add_internal_comment', 'add_affiliate_lead', 'add_affiliate_manual_sale', 'whatsapp_window_check']);
export const W42_STEP_LABELS = {
  add_internal_comment: 'Add internal comment (team only, with @mentions)',
  add_affiliate_lead: 'Add lead under an affiliate',
  add_affiliate_manual_sale: 'Add manual sale for an affiliate',
  whatsapp_window_check: 'WhatsApp service window check',
};
export const W42_STEP_CATEGORY = { add_internal_comment: 'Internal', add_affiliate_lead: 'Affiliate', add_affiliate_manual_sale: 'Affiliate', whatsapp_window_check: 'Conditions' };
export const W42_STEP_FIELDS = {
  add_internal_comment: [['channel', 'Conversation', 'select:any|sms|email|whatsapp|chat'], ['body', 'Comment (merge fields and @First Last mentions allowed)', 'textarea']],
  add_affiliate_lead: [['affiliate', 'Affiliate (code or number)', 'text'], ['campaign_id', 'Affiliate campaign number (optional)', 'number']],
  add_affiliate_manual_sale: [['affiliate', 'Affiliate (code or number; empty = the affiliate who referred this contact)', 'text'], ['campaign_id', 'Sale campaign number', 'number'], ['amount', 'Sale amount in dollars (the commission rule decides the payout)', 'text']],
  whatsapp_window_check: [['then', 'Window open, go to step', 'step'], ['else', 'Window closed, go to step', 'step']],
};
export const W42_STEP_REQUIRED = { add_internal_comment: ['body'], add_affiliate_lead: ['affiliate'], add_affiliate_manual_sale: ['campaign_id', 'amount'] };

// ---------- pure rules (tests run these without a database) ----------
// The next person in a rotation: the one after lastId in the list, wrapping to the first; the first when lastId is gone from the list or null.
export function nextInRotation(list, lastId) {
  const ids = [...new Set((list || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return null;
  const i = ids.indexOf(Number(lastId));
  return ids[i < 0 ? 0 : (i + 1) % ids.length];
}
export const rotationIds = (v) => String(v ?? '').split(/[|,\s]+/).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 50);
// "12.50" or "$1,200" to cents; null when it is not a plain amount.
export function dollarsToCents(v) {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}
// The conversation channels an internal comment may sit on.
export const COMMENT_CHANNELS = ['sms', 'email', 'whatsapp', 'chat'];

// ---------- assign to user, round robin ----------
// Only users of this workspace who are still active take part; the pointer moves under a row lock so two runs never get the same turn.
export async function pickRoundRobin(db, run, step, cfg, { dry = false } = {}) {
  const want = rotationIds(cfg.user_ids);
  if (!want.length) return { error: 'Round robin needs at least one team member' };
  const rows = want.length ? await db.all(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${want.map(() => '?').join(',')})`, [run.workspace_id, ...want]) : [];
  const live = new Set(rows.map((r) => Number(r.id)));
  const list = want.filter((id) => live.has(id));
  if (!list.length) return { error: 'None of the team members in the rotation is active in this workspace' };
  const wf = Number(run.workflow_id) || 0; const sid = String(step.id || '').slice(0, 40);
  const have = await db.get(`SELECT last_user_id FROM crm_workflow_rotation WHERE workspace_id=? AND project_id=? AND workflow_id=? AND step_id=?${dry ? '' : ' FOR UPDATE'}`, [run.workspace_id, run.project_id, wf, sid]);
  const uid = nextInRotation(list, have?.last_user_id);
  if (!dry) await db.run('INSERT INTO crm_workflow_rotation (workspace_id, project_id, workflow_id, step_id, last_user_id) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE last_user_id=VALUES(last_user_id)', [run.workspace_id, run.project_id, wf, sid, uid]);
  return { uid, of: list.length };
}

// ---------- find a custom-object record ----------
// By name (default) or by the value of one of the type's fields. Returns the record row or null. The type is the object key of this project.
export async function findCustomRecord(db, run, cfg, value) {
  const key = String(cfg.record_type || '').trim().toLowerCase().slice(0, 40);
  if (!key || !value) return null;
  const t = await db.get('SELECT id FROM crm_object_types WHERE workspace_id=? AND project_id=? AND object_key=? AND archived_at IS NULL', [run.workspace_id, run.project_id, key]);
  if (!t) return null;
  const field = String(cfg.record_field || '').trim().toLowerCase().replace(/^custom\./, '').slice(0, 40);
  if (!field || field === 'name') {
    return db.get('SELECT id, name FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND archived_at IS NULL AND LOWER(name)=LOWER(?) ORDER BY id LIMIT 1', [run.workspace_id, run.project_id, t.id, value]);
  }
  return db.get(`SELECT r.id, r.name FROM crm_object_records r JOIN crm_custom_fields f ON f.workspace_id=r.workspace_id AND f.project_id=r.project_id AND f.object_type=? AND f.field_key=? AND f.archived_at IS NULL
    JOIN crm_custom_field_values v ON v.field_id=f.id AND v.record_id=r.id AND v.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.type_id=? AND r.archived_at IS NULL AND LOWER(v.value_text)=LOWER(?) ORDER BY r.id LIMIT 1`, [`o${t.id}`, field, run.workspace_id, run.project_id, t.id, value]);
}

// executeStep hands over: db (the step's transaction), scope, run, step, cfg, c (the contact or null), mergeText, dry, next, target.
export async function runW42Step(db, scope, run, step, cfg, c, { mergeText, dry, next, target }) {
  const ok = (detail, extra = {}) => ({ outcome: 'ok', detail, next, ...extra });
  const skip = (detail) => ({ outcome: 'skipped', detail, next });
  const W = run.workspace_id; const P = run.project_id;

  if (step.type === 'assign_to_user') { // round robin
    const pick = await pickRoundRobin(db, run, step, cfg, { dry });
    if (pick.error) return skip(pick.error);
    if (dry) return ok(`Would assign user ${pick.uid} (next in a rotation of ${pick.of})`);
    await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), assignee_id=? WHERE contact_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [pick.uid, c.id, W, P]);
    await db.run('UPDATE crm_conversations SET assigned_to=? WHERE contact_id=? AND workspace_id=? AND project_id=?', [pick.uid, c.id, W, P]);
    return ok(`Assigned to user ${pick.uid} (round robin over ${pick.of})`);
  }

  if (step.type === 'find_custom_object_record_find_company') { // by: custom_record
    const value = (await mergeText(String(cfg.value || ''))).trim();
    const rec = await findCustomRecord(db, run, cfg, value);
    if (!rec) return cfg.if_missing === 'end' ? { outcome: 'end', detail: 'Find record: none found; workflow ended', next: '' } : skip('Find record: none found');
    const res = ok(`Found ${String(cfg.record_type).toLowerCase()} record ${rec.name} (${rec.id})`);
    if (cfg.out && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(cfg.out)) res.vars = { [cfg.out]: Number(rec.id) };
    if (cfg.switch === 'yes') res.setRecord = Number(rec.id);
    return res;
  }

  if (step.type === 'add_internal_comment') {
    if (!c) return skip('No contact');
    const body = (await mergeText(String(cfg.body || ''))).trim().slice(0, 10000);
    if (!body) return skip('The comment came out empty');
    const want = cfg.channel && cfg.channel !== 'any' && COMMENT_CHANNELS.includes(cfg.channel) ? cfg.channel : '';
    let conv = await db.get(`SELECT * FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=?${want ? ' AND channel=?' : ''} AND deleted_at IS NULL ORDER BY COALESCE(last_message_id,0) DESC, id DESC LIMIT 1`, want ? [W, P, c.id, want] : [W, P, c.id]);
    if (dry) return ok(`Would add an internal comment${conv ? '' : ' (a conversation is made first)'}`);
    if (!conv) {
      const ch = want || 'sms';
      const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [W, P, c.id, ch]);
      conv = { id: ins.insertId, channel: ch };
    }
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, source_type, source_name) VALUES (?,?,?,?,'note',?,'note','workflow','Workflow')", [W, P, conv.id, conv.channel, body]);
    await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [r.insertId, `Note: ${body}`.slice(0, 200), conv.id, W]);
    const mentioned = await notifyMentions(db, { ...scope, userId: null }, body, { title: 'Mentioned in a workflow comment', url: `/crm/conversations?project=${P}&c=${conv.id}` });
    await recordMentions(db, scope, conv, r.insertId, mentioned);
    await activity(db, scope, 'workflow.comment', r.insertId, `Internal comment on ${c.name}`);
    return ok(`Internal comment added${mentioned.length ? `, ${mentioned.length} teammate(s) mentioned` : ''}`);
  }

  if (step.type === 'add_affiliate_lead' || step.type === 'add_affiliate_manual_sale') {
    if (!c) return skip('No contact');
    const aff = await import('./affiliates.js');
    const ref = (await mergeText(String(cfg.affiliate || ''))).trim().slice(0, 40);
    const campaignId = Number(cfg.campaign_id) || null;
    if (step.type === 'add_affiliate_lead') {
      if (dry) return ok(`Would add ${c.name} as a lead of affiliate ${ref}`);
      const r = await aff.workflowLead(db, scope, { contactId: c.id, ref, campaignId });
      return r.ok ? ok(r.detail) : skip(r.detail);
    }
    const cents = dollarsToCents(await mergeText(String(cfg.amount ?? '')));
    if (cents == null || cents <= 0) return skip('The sale amount is not a number above zero');
    if (dry) return ok(`Would record a sale of ${(cents / 100).toFixed(2)} for ${c.name}`);
    const r = await aff.workflowSale(db, scope, { contactId: c.id, ref, campaignId, baseCents: cents, refKey: `manual:${run.id || 0}:${step.id || ''}:${run.seq ?? 0}` });
    return r.ok ? ok(r.detail) : skip(r.detail);
  }

  if (step.type === 'whatsapp_window_check') {
    if (!c) return skip('No contact');
    const wa = await import('./whatsapp.js');
    const conv = await db.get("SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel='whatsapp' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", [W, P, c.id]);
    const at = conv ? await wa.lastInboundAt(db, { workspaceId: W, projectId: P }, conv.id) : null;
    const open = wa.withinWindow(at);
    return { outcome: 'branch', detail: `WhatsApp window ${open ? 'open' : 'closed'}${at ? '' : ' (the contact has not written on WhatsApp)'}`, next: target(open ? cfg.then : cfg.else) };
  }
  return { outcome: 'failed', detail: 'Unknown W4.2 step', next: '' };
}
