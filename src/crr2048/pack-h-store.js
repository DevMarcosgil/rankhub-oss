/**
 * Pack H MariaDB Store — Persists CRR 2048 Storm Receipts & Roof Passports (705).
 * Ships dark behind CRR_2048_LIVE_ENABLED (default false).
 */
import crypto from 'node:crypto';

export function buildLeakDetectiveReport({ stainLocation, roofPitch = null, locale = 'en' }) {
  const isEs = String(locale || 'en').toLowerCase().startsWith('es');
  return {
    locale: isEs ? 'es' : 'en',
    certaintyLabel: isEs
      ? 'Causas probables — requiere inspección física para confirmar'
      : 'Likely causes — requires physical roof inspection to confirm',
    isCertainDiagnosis: false,
    stainLocation: stainLocation || (isEs ? 'Techo interior' : 'Interior ceiling'),
    roofPitch,
    likelyEntryPoints: isEs
      ? [
          { rank: 1, component: 'Tapajuntas de penetración / chimenea aguas arriba', note: 'Revisar sellador y contrachapado' },
          { rank: 2, component: 'Valle de techo superior a la mancha', note: 'Comprobar acumulación de residuos o desgaste' },
          { rank: 3, component: 'Tornillería o solape de teja desplazado', note: 'Verificar alineación en la pendiente superior' },
        ]
      : [
          { rank: 1, component: 'Uphill penetration or chimney flashing', note: 'Check sealant and step flashing' },
          { rank: 2, component: 'Roof valley uphill from interior stain', note: 'Inspect for debris damming or worn lining' },
          { rank: 3, component: 'Shifted shingle course or exposed fastener', note: 'Trace uphill along rafter bay' },
        ],
  };
}

export function createPackHStore(pool) {
  const memReceipts = [];
  const memPassports = new Map();

  async function runQuery(sql, params = []) {
    const res = await pool.query(sql, params);
    return Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
  }

  return {
    async createStormReceipt({ workspaceId, projectId, propertyId, stormEventKey, summary }) {
      if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0 || !Number.isSafeInteger(projectId) || projectId <= 0 ||
          !Number.isSafeInteger(Number(propertyId)) || Number(propertyId) <= 0 ||
          typeof stormEventKey !== 'string' || !stormEventKey.trim() || stormEventKey.length > 96) {
        throw Object.assign(new Error('scope_property_and_storm_key_required'), { statusCode: 400 });
      }
      if (!pool) {
        const rec = {
          id: memReceipts.length + 1,
          workspace_id: workspaceId,
          project_id: projectId,
          property_id: propertyId,
          storm_event_key: stormEventKey,
          summary_json: JSON.stringify(summary || {}),
        };
        memReceipts.push(rec);
        return rec;
      }
      const [result] = await pool.query(
        `INSERT INTO va_crr_storm_receipts (workspace_id, project_id, property_id, storm_event_key, summary_json)
         VALUES (?, ?, ?, ?, ?)`,
        [workspaceId, projectId, propertyId, stormEventKey, JSON.stringify(summary || {})]
      );
      const rows = await runQuery(
        'SELECT * FROM va_crr_storm_receipts WHERE workspace_id=? AND project_id=? AND id=?',
        [workspaceId, projectId, result.insertId]
      );
      if (!rows[0]) throw Object.assign(new Error('storm_receipt_changed'), { statusCode: 409 });
      return rows[0];
    },

    async upsertRoofPassport({ workspaceId, projectId = 0, propertyId, entries = [] }) {
      const token = crypto.randomBytes(20).toString('hex');
      if (!pool) {
        const existing = [...memPassports.values()].find((p) => p.workspace_id === workspaceId && Number(p.property_id) === Number(propertyId));
        if (existing) {
          existing.entries_json = JSON.stringify(entries);
          return existing;
        }
        const rec = {
          id: memPassports.size + 1,
          workspace_id: workspaceId,
          project_id: projectId,
          property_id: propertyId,
          transfer_token: token,
          entries_json: JSON.stringify(entries),
        };
        memPassports.set(token, rec);
        return rec;
      }
      const existing = await runQuery(
        `SELECT * FROM va_crr_roof_passports WHERE workspace_id = ? AND property_id = ? LIMIT 1`,
        [workspaceId, propertyId]
      );
      if (existing.length > 0) {
        await runQuery(
          `UPDATE va_crr_roof_passports SET entries_json = ? WHERE id = ? AND workspace_id = ?`,
          [JSON.stringify(entries), existing[0].id, workspaceId]
        );
        return { ...existing[0], entries_json: JSON.stringify(entries) };
      }
      await runQuery(
        `INSERT INTO va_crr_roof_passports (workspace_id, project_id, property_id, transfer_token, entries_json)
         VALUES (?, ?, ?, ?, ?)`,
        [workspaceId, projectId, propertyId, token, JSON.stringify(entries)]
      );
      const created = await runQuery(
        `SELECT * FROM va_crr_roof_passports WHERE workspace_id = ? AND transfer_token = ? LIMIT 1`,
        [workspaceId, token]
      );
      return created[0] || null;
    },

    async getPassportByToken(transferToken) {
      if (!pool) return memPassports.get(transferToken) || null;
      const rows = await runQuery(
        `SELECT * FROM va_crr_roof_passports WHERE transfer_token = ? LIMIT 1`,
        [transferToken]
      );
      return rows[0] || null;
    },
  };
}
