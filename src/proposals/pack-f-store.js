/**
 * Pack F MariaDB Store — Persists all 7 Proposal Covers tables (695-699) + e-sign audit (720).
 * Hard guardrails:
 *   - 4 owner decisions (margin_rate_bps, terms_and_warranty_text, unit_cost_cents, display_mode) default to NULL.
 *   - Price formula: price = Math.round(unit_cost_cents / (1 - margin_rate_bps / 10000)); NULL if either is NULL.
 *   - Proposals take NO deposit/payment (takes_deposit = 0).
 */
import crypto from 'node:crypto';

export const INTERIOR_CATALOG_15 = Object.freeze([
  { sortOrder: 1, itemKey: 'demo_prep', label: 'Demolition & prep', unit: 'SF', supportsBothSides: 0, packSize: 1 },
  { sortOrder: 2, itemKey: 'framing_stud_walls', label: 'Framing — stud walls', unit: 'LF', supportsBothSides: 0, packSize: 1 },
  { sortOrder: 3, itemKey: 'drywall_hang', label: 'Drywall — hang', unit: 'SF', supportsBothSides: 1, packSize: 32 },
  { sortOrder: 4, itemKey: 'tape_mud_finish', label: 'Tape/mud/finish', unit: 'SF', supportsBothSides: 1, packSize: 100 },
  { sortOrder: 5, itemKey: 'doors_preserve_reinstall', label: 'Doors — preserve & reinstall', unit: 'EA', supportsBothSides: 0, packSize: 1 },
  { sortOrder: 6, itemKey: 'trim_baseboard', label: 'Trim — baseboard', unit: 'LF', supportsBothSides: 0, packSize: 12 },
  { sortOrder: 7, itemKey: 'trim_casing', label: 'Trim — casing', unit: 'LF', supportsBothSides: 0, packSize: 7 },
  { sortOrder: 8, itemKey: 'trim_crown', label: 'Trim — crown molding', unit: 'LF', supportsBothSides: 0, packSize: 12 },
  { sortOrder: 9, itemKey: 'paint_walls_ceiling', label: 'Paint — walls & ceiling', unit: 'SF', supportsBothSides: 1, packSize: 350 },
  { sortOrder: 10, itemKey: 'flooring_carpet_touchup', label: 'Flooring touch-up — carpet', unit: 'SF', supportsBothSides: 0, packSize: 1 },
  { sortOrder: 11, itemKey: 'flooring_tile_touchup', label: 'Flooring touch-up — tile', unit: 'SF', supportsBothSides: 0, packSize: 15 },
  { sortOrder: 12, itemKey: 'ceiling_grid_tiles', label: 'Ceiling grid & tiles — tie-in', unit: 'SF', supportsBothSides: 0, packSize: 64 },
  { sortOrder: 13, itemKey: 'hardware', label: 'Hardware', unit: 'PR/EA', supportsBothSides: 0, packSize: 1 },
  { sortOrder: 14, itemKey: 'disposal_dump_haul', label: 'Disposal — dump & haul', unit: 'EA per load', supportsBothSides: 0, packSize: 1 },
  { sortOrder: 15, itemKey: 'accessibility_detail', label: 'Accessibility detail', unit: 'EA', supportsBothSides: 0, packSize: 1 },
]);

export function computeUnitPriceCents(unitCostCents, marginRateBps) {
  if (unitCostCents == null || marginRateBps == null) return null;
  const valid = n => ['string', 'number'].includes(typeof n) && /^\d+$/.test(String(n)) && Number.isSafeInteger(Number(n));
  if (!valid(unitCostCents) || !valid(marginRateBps) || Number(marginRateBps) >= 9500) return null;
  const denominator = 10000n - BigInt(marginRateBps);
  const cents = (BigInt(unitCostCents) * 10000n + denominator / 2n) / denominator;
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

export function buildLowesBuyList(lines = [], catalogMap = new Map()) {
  const buyItems = [];
  for (const line of lines) {
    const effectiveQty = line.bothSides ? Number(line.qty || 0) * 2 : Number(line.qty || 0);
    if (effectiveQty <= 0) continue;
    const cat = catalogMap.get(line.itemKey) || { label: line.label || line.itemKey, unit: line.unit || 'EA', packSize: 1, lowesSku: null };
    const packSize = Math.max(1, Number(cat.packSize || 1));
    const packsNeeded = Math.ceil(effectiveQty / packSize);
    buyItems.push({
      itemKey: line.itemKey,
      label: cat.label,
      unit: cat.unit,
      effectiveQty,
      packSize,
      packsNeeded,
      lowesSku: cat.lowesSku || null,
    });
  }
  return buyItems;
}

export function createPackFStore(pool) {
  const memSettings = new Map();
  const memCatalog = new Map();
  const memChecklists = [];
  const memProposals = new Map();
  const memWorkOrders = [];
  const memBuyLists = [];
  const memEsignEvents = [];

  async function runQuery(sql, params = []) {
    const res = await pool.query(sql, params);
    return Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
  }

  return {
    async getSettings({ workspaceId, projectId = 0 }) {
      if (!pool) {
        return memSettings.get(`${workspaceId}:${projectId}`) || {
          workspace_id: workspaceId,
          project_id: projectId,
          cover_style: 'cover_3_dark_navy_amber',
          margin_rate_bps: null,
          terms_and_warranty_text: null,
          display_mode: null,
        };
      }
      const rows = await runQuery(
        `SELECT id, workspace_id, project_id, cover_style, margin_rate_bps, terms_and_warranty_text, display_mode, updated_at
         FROM va_proposal_cover_settings WHERE workspace_id = ? AND project_id = ? LIMIT 1`,
        [workspaceId, projectId]
      );
      return rows[0] || {
        workspace_id: workspaceId,
        project_id: projectId,
        cover_style: 'cover_3_dark_navy_amber',
        margin_rate_bps: null,
        terms_and_warranty_text: null,
        display_mode: null,
      };
    },

    async saveSettings({ workspaceId, projectId = 0, coverStyle = 'cover_3_dark_navy_amber', marginRateBps = null, termsAndWarrantyText = null, displayMode = null }) {
      if (!pool) {
        const rec = {
          workspace_id: workspaceId,
          project_id: projectId,
          cover_style: coverStyle,
          margin_rate_bps: marginRateBps,
          terms_and_warranty_text: termsAndWarrantyText,
          display_mode: displayMode,
        };
        memSettings.set(`${workspaceId}:${projectId}`, rec);
        return rec;
      }
      await runQuery(
        `INSERT INTO va_proposal_cover_settings (workspace_id, project_id, cover_style, margin_rate_bps, terms_and_warranty_text, display_mode)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           cover_style = VALUES(cover_style),
           margin_rate_bps = VALUES(margin_rate_bps),
           terms_and_warranty_text = VALUES(terms_and_warranty_text),
           display_mode = VALUES(display_mode)`,
        [workspaceId, projectId, coverStyle, marginRateBps, termsAndWarrantyText, displayMode]
      );
      return this.getSettings({ workspaceId, projectId });
    },

    async seedInteriorCatalog({ workspaceId, projectId = 0 }) {
      if (!pool) {
        for (const item of INTERIOR_CATALOG_15) {
          const key = `${workspaceId}:${item.itemKey}`;
          if (!memCatalog.has(key)) {
            memCatalog.set(key, {
              workspace_id: workspaceId,
              project_id: projectId,
              item_key: item.itemKey,
              sort_order: item.sortOrder,
              label: item.label,
              unit: item.unit,
              supports_both_sides: item.supportsBothSides,
              manual_tape_measurement: 1,
              unit_cost_cents: null,
              pack_size: item.packSize,
              lowes_sku: null,
            });
          }
        }
        return [...memCatalog.values()].filter((c) => c.workspace_id === workspaceId);
      }
      for (const item of INTERIOR_CATALOG_15) {
        await runQuery(
          `INSERT IGNORE INTO va_interior_catalog_items
           (workspace_id, project_id, item_key, sort_order, label, unit, supports_both_sides, manual_tape_measurement, unit_cost_cents, pack_size, lowes_sku)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, NULL)`,
          [workspaceId, projectId, item.itemKey, item.sortOrder, item.label, item.unit, item.supportsBothSides, item.packSize]
        );
      }
      return runQuery(
        `SELECT * FROM va_interior_catalog_items WHERE workspace_id = ? ORDER BY sort_order ASC`,
        [workspaceId]
      );
    },

    async saveChecklist({ workspaceId, projectId = 0, jobId, lines = [], photoCount = 0 }) {
      const normalized = lines.map((l) => ({
        itemKey: l.itemKey,
        label: l.label || l.itemKey,
        unit: l.unit || 'EA',
        qty: Number(l.qty || 0),
        bothSides: Boolean(l.bothSides),
        effectiveQty: l.bothSides ? Number(l.qty || 0) * 2 : Number(l.qty || 0),
        provisional: Boolean(l.provisional),
      }));
      if (!pool) {
        const rec = {
          id: memChecklists.length + 1,
          workspace_id: workspaceId,
          project_id: projectId,
          job_id: jobId,
          lines_json: JSON.stringify(normalized),
          photo_count: Number(photoCount || 0),
        };
        memChecklists.push(rec);
        return { ...rec, lines: normalized };
      }
      await runQuery(
        `INSERT INTO va_interior_scope_checklists (workspace_id, project_id, job_id, lines_json, photo_count)
         VALUES (?, ?, ?, ?, ?)`,
        [workspaceId, projectId, jobId, JSON.stringify(normalized), Number(photoCount || 0)]
      );
      return { workspace_id: workspaceId, project_id: projectId, job_id: jobId, lines: normalized, photo_count: Number(photoCount || 0) };
    },

    async createProposal({ workspaceId, projectId = 0, jobId, templateKey = 'interior_26_149_starter', coverStyle = 'cover_3_dark_navy_amber' }) {
      const token = crypto.randomBytes(24).toString('hex');
      if (!pool) {
        const rec = {
          id: memProposals.size + 1,
          workspace_id: workspaceId,
          project_id: projectId,
          job_id: jobId,
          template_key: templateKey,
          cover_style: coverStyle,
          customer_token: token,
          status: 'draft',
          selected_tier: null,
          signed_total_cents: null,
          signed_by_name: null,
          signed_at: null,
          takes_deposit: 0,
        };
        memProposals.set(token, rec);
        return rec;
      }
      await runQuery(
        `INSERT INTO va_cover_proposals
         (workspace_id, project_id, job_id, template_key, cover_style, customer_token, status, takes_deposit)
         VALUES (?, ?, ?, ?, ?, ?, 'draft', 0)`,
        [workspaceId, projectId, jobId, templateKey, coverStyle, token]
      );
      const rows = await runQuery(
        `SELECT * FROM va_cover_proposals WHERE workspace_id = ? AND project_id = ? AND BINARY customer_token = ? LIMIT 1`,
        [workspaceId, projectId, token]
      );
      return rows[0] || null;
    },

    async getProposalByToken(customerToken, scope = {}) {
      if (!customerToken) return null;
      if (!pool) return memProposals.get(customerToken) || null;
      const rows = await runQuery(
        `SELECT * FROM va_cover_proposals WHERE workspace_id = ? AND project_id = ? AND BINARY customer_token = ? LIMIT 1`,
        [scope.workspaceId, scope.projectId, customerToken]
      );
      return rows[0] || null;
    },

    async getProposalById({ workspaceId, projectId, proposalId }) {
      if (!pool) {
        for (const p of memProposals.values()) {
          if (p.workspace_id === workspaceId && p.project_id === projectId && Number(p.id) === Number(proposalId)) return p;
        }
        return null;
      }
      const rows = await runQuery(
        `SELECT * FROM va_cover_proposals WHERE workspace_id = ? AND project_id = ? AND id = ? LIMIT 1`,
        [workspaceId, projectId, proposalId]
      );
      return rows[0] || null;
    },

    async signProposalByToken({ customerToken, selectedTier, signedByName, signedTotalCents = null, checklistLines = [] }) {
      // Migration 698 stores a signed amount only. Until approved tier prices and a
      // server-side materials snapshot exist, a public submission cannot set either.
      if (pool) throw Object.assign(new Error('approved_pricing_required'), { statusCode: 409 });
      const validTiers = new Set(['good', 'better', 'best']);
      const tier = String(selectedTier || '').toLowerCase();
      if (!validTiers.has(tier)) throw new Error('invalid_tier');
      if (!signedByName || !String(signedByName).trim()) throw new Error('signer_name_required');

      const proposal = await this.getProposalByToken(customerToken);
      if (!proposal) return null;

      const catalogMap = new Map(INTERIOR_CATALOG_15.map((c) => [c.itemKey, c]));
      const buyItems = buildLowesBuyList(checklistLines, catalogMap);

      proposal.status = 'signed';
      proposal.selected_tier = tier;
      proposal.signed_by_name = signedByName.trim();
      proposal.signed_total_cents = signedTotalCents;
      proposal.signed_at = new Date().toISOString();
      const workOrder = {
        id: memWorkOrders.length + 1,
        workspace_id: proposal.workspace_id,
        project_id: proposal.project_id,
        job_id: proposal.job_id,
        proposal_id: proposal.id,
        signed_tier: tier,
        signed_total_cents: signedTotalCents,
        schedule_hold_status: 'hold_requested',
      };
      memWorkOrders.push(workOrder);
      const buyList = {
        id: memBuyLists.length + 1,
        workspace_id: proposal.workspace_id,
        project_id: proposal.project_id,
        job_id: proposal.job_id,
        vendor_name: 'Lowes',
        items_json: JSON.stringify(buyItems),
        status: 'draft',
      };
      memBuyLists.push(buyList);
      memEsignEvents.push({
        workspace_id: proposal.workspace_id,
        project_id: proposal.project_id,
        proposal_id: proposal.id,
        event_type: 'customer_signed',
        selected_tier: tier,
        signed_total_cents: signedTotalCents,
        actor_name: signedByName.trim(),
      });
      return { proposal, jobStatus: 'Sold', workOrder, buyList: { ...buyList, items: buyItems }, takesDeposit: false };
    },
  };
}
