// Idempotent loader & seeder for RankHub's Insurance Restoration Trades, Price Book, Priced System Batches, and Scope Assemblies.
// Scoped strictly by (workspace_id, project_id). Never overwrites a trade rate or catalog price that a user already customized
// unless overwrite=true is explicitly requested.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { tx } from '../crm/store.js';
import * as catalog from './catalog.js';

let CACHED_PACK = null;

export function loadInsurancePricebook() {
  if (!CACHED_PACK) {
    const raw = JSON.parse(fs.readFileSync(new URL('../../data/insurance-price-book.json', import.meta.url), 'utf8'));
    CACHED_PACK = Object.freeze(raw);
  }
  return CACHED_PACK;
}

async function seedTradesInTx(db, scope, trades, { overwriteRates = false } = {}) {
  const existingRows = await db.all(
    'SELECT id, name, hourly_rate_cents FROM field_trades WHERE workspace_id=? AND project_id=? FOR UPDATE',
    [scope.workspaceId, scope.projectId],
  );
  const byLower = new Map(existingRows.map((r) => [String(r.name).toLowerCase(), r]));
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  for (const tr of trades) {
    const cur = byLower.get(tr.name.toLowerCase());
    if (!cur) {
      await db.run(
        'INSERT INTO field_trades (workspace_id, project_id, name, hourly_rate_cents) VALUES (?,?,?,?)',
        [scope.workspaceId, scope.projectId, tr.name, tr.hourly_rate_cents],
      );
      created += 1;
    } else if (cur.hourly_rate_cents == null || (overwriteRates && Number(cur.hourly_rate_cents) !== tr.hourly_rate_cents)) {
      await db.run(
        'UPDATE field_trades SET hourly_rate_cents=? WHERE id=? AND workspace_id=? AND project_id=?',
        [tr.hourly_rate_cents, cur.id, scope.workspaceId, scope.projectId],
      );
      updated += 1;
    } else {
      unchanged += 1;
    }
  }
  return { created, updated, unchanged, total: trades.length };
}

export async function seedInsuranceTrades(scope, opts = {}) {
  const pack = loadInsurancePricebook();
  const overwriteRates = opts.overwrite_rates === true || opts.overwrite_rates === '1' || opts.overwriteRates === true;
  return tx((db) => seedTradesInTx(db, scope, pack.trades, { overwriteRates }));
}

const SOURCE_TO_MEASURE_KEY = Object.freeze({
  Squares: 'squares',
  RoofFloor: 'area_sqft',
  Eaves: 'eave_ft',
  Rakes: 'rake_ft',
  Ridge: 'ridge_ft',
  Hips: 'hip_ft',
  Valleys: 'valley_ft',
  StepFlash: 'step_ft',
  Gutters: 'eave_ft',
});

export async function seedInsurancePricebook(scope, opts = {}) {
  const pack = loadInsurancePricebook();
  const overwritePrices = opts.overwrite_prices === true || opts.overwrite_prices === '1' || opts.overwritePrices === true;
  return tx(async (db) => {
    const tradeSummary = await seedTradesInTx(db, scope, pack.trades, { overwriteRates: overwritePrices });

    const existingItems = await db.all(
      'SELECT * FROM field_catalog WHERE workspace_id=? AND project_id=? FOR UPDATE',
      [scope.workspaceId, scope.projectId],
    );
    const byCode = new Map();
    const byName = new Map();
    for (const r of existingItems) {
      if (r.item_code) byCode.set(String(r.item_code).toUpperCase(), r);
      if (r.name) byName.set(String(r.name).toLowerCase(), r);
    }

    let itemsCreated = 0;
    let itemsUpdated = 0;
    let itemsUnchanged = 0;
    const codeToCatalogId = new Map();

    for (const raw of pack.items) {
      const codeKey = String(raw.item_code).toUpperCase();
      const nameKey = String(raw.name).toLowerCase();
      const cur = byCode.get(codeKey) || byName.get(nameKey) || null;
      const mKey = SOURCE_TO_MEASURE_KEY[raw.quantity_source] || 'each';
      const payload = {
        name: raw.name,
        type: (raw.unit_materials_cents || 0) > 0 ? 'material' : 'labor',
        measure_key: mKey,
        coverage: 1,
        unit: raw.unit || 'each',
        waste_pct: 0,
        tax_pct: 0,
        pitch_band: 'any',
        sku: raw.item_code,
        category: raw.category,
        item_code: raw.item_code,
        long_description: raw.long_description || raw.name,
        estimate_unit: raw.estimate_unit,
        default_action: raw.default_action,
        unit_materials_cents: raw.unit_materials_cents ?? null,
        unit_labor_cents: raw.unit_labor_cents ?? null,
        unit_equipment_cents: raw.unit_equipment_cents ?? null,
        unit_market_cents: raw.unit_market_cents ?? null,
        labor_hours_per_unit: raw.labor_hours_per_unit ?? null,
        trade: raw.trade || null,
        quantity_source: raw.quantity_source || 'typed',
        include_subtractions: raw.include_subtractions === 0 ? 'no' : 'yes',
        apply_op: raw.apply_op === 0 ? 'no' : 'yes',
        price_list_name: pack.price_list_name,
        effective_month: pack.effective_month,
        price_source_note: pack.price_source_note,
      };

      if (!cur) {
        const f = catalog.itemFields(payload);
        const id = await catalog.insertItem(db, scope, f);
        codeToCatalogId.set(codeKey, Number(id));
        byCode.set(codeKey, { id, item_code: raw.item_code, name: raw.name });
        byName.set(nameKey, { id, item_code: raw.item_code, name: raw.name });
        itemsCreated += 1;
      } else {
        codeToCatalogId.set(codeKey, Number(cur.id));
        const hasPriceAlready = cur.unit_materials_cents != null || cur.unit_labor_cents != null || cur.unit_equipment_cents != null || cur.unit_market_cents != null;
        if (!hasPriceAlready || overwritePrices) {
          await db.run(
            `UPDATE field_catalog
                SET item_code=COALESCE(item_code, ?),
                    category=COALESCE(category, ?),
                    long_description=COALESCE(long_description, ?),
                    estimate_unit=?,
                    default_action=?,
                    unit_materials_cents=?,
                    unit_labor_cents=?,
                    unit_equipment_cents=?,
                    unit_market_cents=?,
                    labor_hours_per_unit=?,
                    trade=?,
                    quantity_source=?,
                    include_subtractions=?,
                    apply_op=?,
                    price_list_name=?,
                    effective_month=?,
                    price_source_note=?,
                    active=1,
                    revision=revision+1
              WHERE id=? AND workspace_id=? AND project_id=?`,
            [
              raw.item_code, raw.category, raw.long_description || raw.name,
              raw.estimate_unit, raw.default_action,
              raw.unit_materials_cents ?? null, raw.unit_labor_cents ?? null, raw.unit_equipment_cents ?? null, raw.unit_market_cents ?? null,
              raw.labor_hours_per_unit ?? null, raw.trade || null, raw.quantity_source || 'typed',
              raw.include_subtractions === 0 ? 0 : 1, raw.apply_op === 0 ? 0 : 1,
              pack.price_list_name, pack.effective_month, pack.price_source_note,
              cur.id, scope.workspaceId, scope.projectId,
            ],
          );
          itemsUpdated += 1;
        } else {
          itemsUnchanged += 1;
        }
      }
    }

    // Seed priced system batches (field_catalog_batches + field_catalog_batch_items)
    const existingBatches = await db.all(
      'SELECT id, name FROM field_catalog_batches WHERE workspace_id=? AND project_id=? FOR UPDATE',
      [scope.workspaceId, scope.projectId],
    );
    const batchByName = new Map(existingBatches.map((b) => [String(b.name).toLowerCase(), b]));
    let batchesCreated = 0;
    let batchesUnchanged = 0;
    for (const b of pack.batches) {
      if (batchByName.has(b.name.toLowerCase())) {
        batchesUnchanged += 1;
        continue;
      }
      const catalogIds = (b.item_codes || [])
        .map((c) => codeToCatalogId.get(String(c).toUpperCase()))
        .filter((id) => Number.isInteger(id) && id > 0);
      if (!catalogIds.length) continue;
      const ins = await db.run(
        'INSERT INTO field_catalog_batches (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)',
        [scope.workspaceId, scope.projectId, b.name, scope.userId ?? null],
      );
      const batchId = Number(ins.insertId);
      for (let i = 0; i < catalogIds.length; i++) {
        await db.run(
          'INSERT INTO field_catalog_batch_items (workspace_id, project_id, batch_id, catalog_id, sort_order) VALUES (?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, batchId, catalogIds[i], i],
        );
      }
      batchesCreated += 1;
    }

    // Seed questionnaire scope assemblies (field_assemblies + questions + lines)
    const existingAssemblies = await db.all(
      'SELECT id, name FROM field_assemblies WHERE workspace_id=? AND project_id=? FOR UPDATE',
      [scope.workspaceId, scope.projectId],
    );
    const asmByName = new Map(existingAssemblies.map((a) => [String(a.name).toLowerCase(), a]));
    let assembliesCreated = 0;
    let assembliesUnchanged = 0;
    for (const a of pack.assemblies) {
      if (asmByName.has(a.name.toLowerCase())) {
        assembliesUnchanged += 1;
        continue;
      }
      const ins = await db.run(
        'INSERT INTO field_assemblies (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)',
        [scope.workspaceId, scope.projectId, a.name, scope.userId ?? null],
      );
      const asmId = Number(ins.insertId);
      const qids = [];
      for (let i = 0; i < a.prompts.length; i++) {
        const qi = await db.run(
          'INSERT INTO field_assembly_questions (workspace_id, project_id, assembly_id, prompt, sort_order) VALUES (?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, asmId, String(a.prompts[i]).slice(0, 200), i],
        );
        qids.push(Number(qi.insertId));
      }
      for (let i = 0; i < a.lines.length; i++) {
        const ln = a.lines[i];
        const qid = Number.isInteger(ln.question) && qids[ln.question] ? qids[ln.question] : null;
        await db.run(
          'INSERT INTO field_assembly_lines (workspace_id, project_id, assembly_id, description, question_id, sort_order) VALUES (?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, asmId, String(ln.description).slice(0, 300), qid, i],
        );
      }
      assembliesCreated += 1;
    }

    return {
      price_list_name: pack.price_list_name,
      effective_month: pack.effective_month,
      trades: tradeSummary,
      items: { created: itemsCreated, updated: itemsUpdated, unchanged: itemsUnchanged, total: pack.items.length },
      batches: { created: batchesCreated, unchanged: batchesUnchanged, total: pack.batches.length },
      assemblies: { created: assembliesCreated, unchanged: assembliesUnchanged, total: pack.assemblies.length },
      seed_id: crypto.randomUUID(),
    };
  });
}
