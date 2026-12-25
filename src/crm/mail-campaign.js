// src/crm/mail-campaign.js - KW Wave 3 F9: direct mail as a campaign channel.
// KW Command counts direct-mail campaigns beside email; RankHub campaigns were email/SMS/
// WhatsApp only. A mail campaign is an ordinary crm_campaigns row with channel='mail' whose
// body is the letter text. v1 is export-based — there is no external mail API: the audience
// is frozen with the same smart-list machinery email uses (messaging.audience's inputs:
// list filters -> queryContacts), one crm_mail_pieces row per reachable contact
// (migration 939), and the print-ready pack is a CSV whose rows are exactly the frozen
// pieces, each with its merge-filled letter. Pieces move queued -> exported (the pack
// step, the outbound-equivalent action) -> mailed (marked by hand once the print shop or
// the mailbox run is done). Nothing here sends anything anywhere.
// A contact is reachable when the record carries a name and a full postal address
// (line 1, city, state, ZIP) — the fields a printed envelope needs. Everyone else in the
// audience is frozen as excluded with the missing pieces named, never silently dropped.
import { q, one } from '../db.js';
import { fail, idOf, tx, activity } from './store.js';
import { readSmartList, queryContacts, renderMergeFields } from './depth.js';
import { toCsv } from '../util/csv.js';

const str = (v, { max = 200, min = 0, label = 'Value' } = {}) => {
  const s = String(v ?? '').trim();
  if (s.length < min) fail(400, `${label} is required`);
  if (s.length > max) fail(400, `${label} is too long`);
  return s;
};
const confirmed = (v) => ['1', 'true', 'on', true].includes(v);

export async function readMailCampaign(scope, campaignId) {
  const k = await one('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(campaignId, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  if (k.channel !== 'mail') fail(400, 'That campaign is not a direct-mail campaign');
  return k;
}

// Same create/update shape as messaging.saveCampaign, minus the email/SMS channel gate:
// a draft can be edited; a frozen (snapshotted) one cannot.
export async function saveMailCampaign(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Campaign name' });
  const body = str(input.body, { max: 10000, min: 1, label: 'Letter' });
  const listId = input.list_id ? (await readSmartList(scope, input.list_id)).id : null;
  return tx(async (db) => {
    if (input.campaign_id) {
      const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
      if (!k) fail(404, 'Campaign not found');
      if (k.channel !== 'mail') fail(400, 'That campaign is not a direct-mail campaign');
      if (k.status !== 'draft') fail(409, 'A frozen mail campaign cannot be edited; copy it instead');
      await db.run('UPDATE crm_campaigns SET name=?, body=?, list_id=? WHERE id=? AND workspace_id=? AND project_id=?', [name, body, listId, k.id, scope.workspaceId, scope.projectId]);
      return { id: Number(k.id) };
    }
    const r = await db.run('INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, list_id, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, name, 'mail', '', body, listId, scope.userId ?? null]);
    await activity(db, scope, 'campaign.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}

// The audience, resolved exactly like an email campaign's (smart-list filters, or the whole
// project when no list is chosen), with each contact's postal completeness judged.
export async function previewMailCampaign(scope, campaignId) {
  const k = await readMailCampaign(scope, campaignId);
  const filters = k.list_id ? (await readSmartList(scope, k.list_id)).filters : {};
  const items = (await queryContacts(scope, filters, { limit: 1000 })).items;
  const rows = [];
  for (const c of items) {
    const missing = [];
    if (!String(c.name || '').trim()) missing.push('name');
    if (!String(c.address_line1 || '').trim()) missing.push('street address');
    if (!String(c.city || '').trim()) missing.push('city');
    if (!String(c.state || '').trim()) missing.push('state');
    if (!String(c.postal || '').trim()) missing.push('ZIP');
    rows.push({
      contact_id: Number(c.id), name: c.name || '',
      address: [c.address_line1, c.address_line2, [c.city, c.state].filter(Boolean).join(', '), c.postal].filter((x) => String(x || '').trim()).join(', '),
      eligibility: missing.length ? 'excluded' : 'eligible',
      reason: missing.length ? `No ${missing.join(', ')} on the record` : '',
    });
  }
  return { campaign: k, rows, eligible: rows.filter((r) => r.eligibility === 'eligible').length, excluded: rows.filter((r) => r.eligibility === 'excluded').length };
}

// Freeze: the eligible audience becomes queued pieces; every audience member (eligible and
// excluded alike) gets a crm_campaign_recipients row, the same ledger email freezes write.
export async function freezeMailCampaign(scope, input) {
  if (!confirmed(input.confirm)) fail(400, 'Confirm the freeze');
  const preview = await previewMailCampaign(scope, input.campaign_id);
  return tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? FOR UPDATE', [preview.campaign.id, scope.workspaceId]);
    if (k.status === 'snapshotted') {
      const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_mail_pieces WHERE campaign_id=? AND workspace_id=?', [k.id, scope.workspaceId])).n);
      return { id: Number(k.id), already: true, pieces: n };
    }
    let pieces = 0;
    for (const r of preview.rows) {
      await db.run('INSERT INTO crm_campaign_recipients (campaign_id, contact_id, workspace_id, project_id, destination, eligibility, reason, message_id) VALUES (?,?,?,?,?,?,?,NULL)',
        [k.id, r.contact_id, scope.workspaceId, scope.projectId, r.address, r.eligibility, r.reason]);
      if (r.eligibility === 'eligible') {
        await db.run('INSERT IGNORE INTO crm_mail_pieces (workspace_id, project_id, campaign_id, contact_id, status) VALUES (?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, k.id, r.contact_id, 'queued']);
        pieces++;
      }
    }
    await db.run("UPDATE crm_campaigns SET status='snapshotted', snapshot_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.snapshotted', k.id, `${pieces} mail piece(s), ${preview.excluded} excluded; nothing sent`);
    return { id: Number(k.id), pieces, excluded: preview.excluded };
  });
}

export async function listMailPieces(scope, campaignId) {
  const k = await readMailCampaign(scope, campaignId);
  const rows = await q(`SELECT p.*, c.name AS contact_name FROM crm_mail_pieces p JOIN crm_contacts c ON c.id=p.contact_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.campaign_id=? ORDER BY p.id LIMIT 1000`, [scope.workspaceId, scope.projectId, k.id]);
  const counts = { queued: 0, exported: 0, mailed: 0 };
  for (const r of rows) if (counts[r.status] !== undefined) counts[r.status]++;
  return { counts, pieces: rows.map((r) => ({ ...r, id: Number(r.id), contact_id: Number(r.contact_id), campaign_id: Number(r.campaign_id) })) };
}

// Export is the outbound-equivalent step (the tool layer admin-gates it like a send):
// queued pieces become exported and the pack can be downloaded. It prints nothing and
// posts nothing — it hands the frozen audience to whoever prints and mails it.
export async function exportMailPack(scope, input) {
  if (!confirmed(input.confirm)) fail(400, 'Confirm the export');
  const k = await readMailCampaign(scope, input.campaign_id);
  if (k.status !== 'snapshotted') fail(409, 'Freeze the audience before exporting the pack');
  return tx(async (db) => {
    const r = await db.run("UPDATE crm_mail_pieces SET status='exported', exported_at=CURRENT_TIMESTAMP(3) WHERE campaign_id=? AND workspace_id=? AND status='queued'", [k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.mail_exported', k.id, `${r.affectedRows} piece(s) exported`);
    return { id: Number(k.id), exported: Number(r.affectedRows) };
  });
}

export async function markMailed(scope, input) {
  const k = await readMailCampaign(scope, input.campaign_id);
  return tx(async (db) => {
    const r = await db.run("UPDATE crm_mail_pieces SET status='mailed', mailed_at=CURRENT_TIMESTAMP(3) WHERE campaign_id=? AND workspace_id=? AND status='exported'", [k.id, scope.workspaceId]);
    await activity(db, scope, 'campaign.mail_mailed', k.id, `${r.affectedRows} piece(s) marked mailed`);
    return { id: Number(k.id), mailed: Number(r.affectedRows) };
  });
}

// The print-ready pack: one row per exported (or already mailed) piece — the mailing
// address and the letter with that contact's merge fields filled. Rows are the frozen
// pieces by construction, so the file can never drift from the frozen audience.
export async function mailPackCsv(scope, campaignId) {
  const k = await readMailCampaign(scope, campaignId);
  const rows = await q(`SELECT p.contact_id, c.name, c.address_line1, c.address_line2, c.city, c.state, c.postal, c.country
    FROM crm_mail_pieces p JOIN crm_contacts c ON c.id=p.contact_id AND c.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.campaign_id=? AND p.status IN ('exported','mailed') ORDER BY p.id`, [scope.workspaceId, scope.projectId, k.id]);
  if (!rows.length) fail(409, 'Export the pack first — no exported pieces yet');
  const out = [];
  for (const r of rows) {
    out.push({
      name: r.name || '', address_line1: r.address_line1 || '', address_line2: r.address_line2 || '',
      city: r.city || '', state: r.state || '', postal: r.postal || '', country: r.country || '',
      letter: await renderMergeFields(scope, k.body, r.contact_id),
    });
  }
  const csv = toCsv([
    { key: 'name', label: 'Name' }, { key: 'address_line1', label: 'Address 1' }, { key: 'address_line2', label: 'Address 2' },
    { key: 'city', label: 'City' }, { key: 'state', label: 'State' }, { key: 'postal', label: 'ZIP' }, { key: 'country', label: 'Country' },
    { key: 'letter', label: 'Letter' },
  ], out);
  return { csv, filename: `mail-pack-campaign-${k.id}.csv`, count: out.length };
}
