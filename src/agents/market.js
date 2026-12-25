// W7 Stage 3 — Agent Market (flag AGENT_MARKET, migration 891): workspaces
// sell agent packages and company templates to each other, at their own
// price, inside RankHub. Deliberately last in the W7 sequence: the market
// sells exactly what Stage 2's template format defines — a listing's payload
// IS a Stage 2 template document (a single package's closure, or a whole
// company template), and a purchase installs through the Stage 2 install
// path into the buyer's workspace.
//
// Terms are Marcos's (Dec 16, 2026) and are not negotiable in code: sellers
// set their own one-time price in integer cents (free listings allowed);
// the platform take is 5%, recorded on every sale as gross / platform fee /
// seller net. There is no platform Stripe Connect in this codebase and the
// platform Stripe module is subscription checkout for RankHub's own plans,
// so a paid sale is recorded with payment_status 'pending_collection': the
// sale ledger and the install are real, money movement is NOT wired here
// and is the go-live gate before AGENT_MARKET is ever flipped on. A free
// listing's sale is recorded with payment_status 'free'.
//
// Scan-before-install is non-negotiable (the ClawHavoc precedent: ClawHub's
// Feb 2026 incident, 341 malicious skills from one campaign, is why every
// artifact is scanned pre-publication there since Oct 2026). The Stage 2
// scanner (src/agents/templates.js) is the ONLY scanner: a listing is
// scanned at create, again at submit, again at curator approval, and again
// at purchase — a failure at any gate blocks the step and is reported,
// never silently passed. There is no second scanner in this file.
//
// Curated first (the brief's call, against ClawHub's open-publishing
// lesson): listings start as drafts; the seller submits; only a platform
// curator can approve a listing live or reject it. The curator is the
// codebase's existing platform pattern — an owner/admin session user whose
// id is on config.platformAdminUserIds (see src/launch/platform-access.js).
// A seller can never approve their own listing: the approve/reject store
// paths are only reachable through the plugin's curator gate.
//
// Tenant isolation (External User standard): a seller's drafts/pendings are
// invisible to other workspaces (absent, i.e. 404 — existence does not
// leak); browse serves META ONLY for live listings, never the payload; the
// payload crosses workspaces exactly once, inside a recorded purchase,
// into the buyer's workspace, through the Stage 2 install (structure only —
// the scanner and the install rules already keep records and keys out).
// One sale per (listing, buyer workspace, buyer project): a repeat purchase
// into the same project is refused with the original sale named, never a
// silent second charge on the ledger.

import { config } from '../config.js';
import {
  validateTemplateDocument, scanTemplatePayload, templateSlug, importCompanyTemplate,
} from './templates.js';

export const MARKET_PLATFORM_FEE_PERCENT = 5;

export function marketEnabled() {
  return Boolean(config.agentMarket);
}

// The curator gate, following the codebase's platform pattern: an
// owner/admin whose user id is allowlisted as a platform admin.
export function isMarketCurator(auth) {
  const user = auth?.user;
  if (!user || !['owner', 'admin'].includes(user.role)) return false;
  return (config.platformAdminUserIds || []).map(Number).includes(Number(user.id));
}

function fail(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const parseJson = (v, dflt) => { if (v == null) return dflt; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return dflt; } };
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------------------
// The split. Money is integer cents (repo rule 13). The fee is 5% of the
// gross, rounded to the nearest cent; the seller net is the remainder, so
// fee + net always sums exactly to the gross on the sale record.
// ---------------------------------------------------------------------------
export function splitPrice(grossCents) {
  if (!Number.isInteger(grossCents) || grossCents < 0) {
    throw fail('market_price_invalid', 'a listing price must be a whole number of cents, zero or more');
  }
  const platform_fee_cents = Math.round((grossCents * MARKET_PLATFORM_FEE_PERCENT) / 100);
  return { gross_cents: grossCents, platform_fee_cents, seller_net_cents: grossCents - platform_fee_cents };
}

function assertPrice(priceCents) {
  splitPrice(priceCents); // throws market_price_invalid on a bad price
  return priceCents;
}

// ---------------------------------------------------------------------------
// A package listing is a template document holding exactly one package's
// closure: the package itself, its team members when it is a team (and the
// team when it is a member's package is NOT pulled in — the seller lists
// what they picked), the flows those packages bind, and the SOPs they bind.
// The result is a raw document; validateTemplateDocument owns its shape and
// checksum, the scanner owns its safety — this filter owns only the cut.
// ---------------------------------------------------------------------------
export function filterDocumentToPackage(doc, packageSlug) {
  const packages = Array.isArray(doc?.packages) ? doc.packages : [];
  const target = packages.find((p) => p.slug === packageSlug);
  if (!target) throw fail('package_not_in_document', `package '${packageSlug}' is not in this template document`);
  const keep = new Set([target.slug]);
  // Team closure: a team's members ride with it (the validator requires the
  // manifest to resolve inside the document). One level is the library rule;
  // the loop still runs to a fixed point so nothing dangles.
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of packages) {
      if (!keep.has(p.slug) || p.kind !== 'team' || !p.team) continue;
      for (const m of p.team.members || []) {
        if (!keep.has(m.package)) { keep.add(m.package); grew = true; }
      }
    }
  }
  const kept = packages.filter((p) => keep.has(p.slug));
  const flowSlugs = new Set(kept.flatMap((p) => (p.flow_bindings || []).map((b) => b.flow_slug).filter(Boolean)));
  const sopRefs = new Set(kept.flatMap((p) => (p.sop_bindings || []).map((b) => b.ref).filter(Boolean)));
  return {
    format: doc.format, format_version: doc.format_version,
    slug: target.slug, name: target.name, description: doc.description || '',
    packages: kept,
    flows: (Array.isArray(doc.flows) ? doc.flows : []).filter((f) => flowSlugs.has(f.slug)),
    sops: (Array.isArray(doc.sops) ? doc.sops : []).filter((s) => sopRefs.has(s.slug)),
  };
}

// ---------------------------------------------------------------------------
// Listing meta — the ONLY shape browse and seller lists ever serve. Counts
// come from the listing's own document; the payload is never in here.
// ---------------------------------------------------------------------------
export function listingMeta(rec) {
  if (!rec) return null;
  const doc = rec.document || {};
  return {
    id: rec.id, slug: rec.slug, kind: rec.kind,
    title: rec.title, description: rec.description || '',
    price_cents: rec.price_cents, status: rec.status,
    seller_workspace_id: rec.seller_workspace_id,
    counts: doc.counts || {
      packages: (doc.packages || []).length, flows: (doc.flows || []).length, sops: (doc.sops || []).length,
    },
    checksum_sha256: rec.checksum_sha256 || doc.checksum_sha256 || null,
    reject_reason: rec.reject_reason || null,
    live_at: rec.live_at || null, created_at: rec.created_at || null, updated_at: rec.updated_at || null,
  };
}

const saleOut = (rec) => (rec ? { ...rec, install_report: rec.install_report || null } : null);

// ---------------------------------------------------------------------------
// The store (migration 891). Workspace-scoped seller reads; cross-workspace
// reads exist only as (a) live-listing meta for browse and (b) the curator
// queue — both meta-only, both deliberate.
// ---------------------------------------------------------------------------
export function createMarketStore({ pool = null, inMemory = false, workLog = null } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('market_store_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'MARKET_STORE_POOL_REQUIRED';
    throw err;
  }
  const events = [];
  const emit = async (entry) => { events.push(entry); if (workLog) { try { await workLog(entry); } catch { /* never blocks */ } } };

  let backend;
  if (inMemory && !pool) {
    let seq = 1;
    let saleSeq = 1;
    const listings = new Map();
    const sales = [];
    backend = {
      async insertListing(row) { const rec = { ...row, id: seq++ }; listings.set(rec.id, rec); return rec; },
      async updateListing(id, patch) { const rec = listings.get(id); if (!rec) return null; Object.assign(rec, patch); return rec; },
      async getListing(id) { return listings.get(Number(id)) || null; },
      async listBySeller(ws) { return [...listings.values()].filter((r) => r.seller_workspace_id === ws).sort((a, b) => b.id - a.id); },
      async listByStatus(status) { return [...listings.values()].filter((r) => r.status === status).sort((a, b) => b.id - a.id); },
      async slugTaken(ws, slug) { return [...listings.values()].some((r) => r.seller_workspace_id === ws && r.slug === slug); },
      async insertSale(row) { const rec = { ...row, id: saleSeq++ }; sales.push(rec); return rec; },
      async findSale(listingId, buyerWs, projectId) {
        return sales.find((s) => s.listing_id === Number(listingId) && s.buyer_workspace_id === buyerWs && s.buyer_project_id === Number(projectId)) || null;
      },
      async listSalesWhere(key, ws) { return sales.filter((s) => s[key] === ws).sort((a, b) => b.id - a.id); },
    };
  } else {
    const rowOut = (r) => (r ? {
      id: Number(r.id), seller_workspace_id: Number(r.seller_workspace_id),
      seller_user_id: r.seller_user_id == null ? null : Number(r.seller_user_id),
      slug: r.slug, kind: r.kind, title: r.title, description: r.description || '',
      price_cents: Number(r.price_cents), status: r.status,
      document: parseJson(r.payload_json, null), checksum_sha256: r.checksum_sha256,
      scan: parseJson(r.scan_json, null), reject_reason: r.reject_reason || null,
      live_at: r.live_at || null, created_at: r.created_at, updated_at: r.updated_at,
    } : null);
    const saleRowOut = (r) => (r ? {
      id: Number(r.id), listing_id: Number(r.listing_id),
      seller_workspace_id: Number(r.seller_workspace_id), buyer_workspace_id: Number(r.buyer_workspace_id),
      buyer_user_id: r.buyer_user_id == null ? null : Number(r.buyer_user_id),
      buyer_project_id: Number(r.buyer_project_id),
      gross_cents: Number(r.gross_cents), platform_fee_cents: Number(r.platform_fee_cents),
      seller_net_cents: Number(r.seller_net_cents), payment_status: r.payment_status,
      install_report: parseJson(r.install_report_json, null), created_at: r.created_at,
    } : null);
    const COLS = 'id, seller_workspace_id, seller_user_id, slug, kind, title, description, price_cents, status, payload_json, checksum_sha256, scan_json, reject_reason, live_at, created_at, updated_at';
    backend = {
      async insertListing(row) {
        const [res] = await pool.query(
          `INSERT INTO va_market_listings (seller_workspace_id, seller_user_id, slug, kind, title, description, price_cents, status, payload_json, checksum_sha256, scan_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
          [row.seller_workspace_id, row.seller_user_id, row.slug, row.kind, row.title, row.description, row.price_cents,
            JSON.stringify(row.document), row.checksum_sha256, JSON.stringify(row.scan)]);
        return this.getListing(res.insertId);
      },
      async updateListing(id, patch) {
        const sets = [];
        const vals = [];
        // TIMESTAMP columns take 'YYYY-MM-DD HH:MM:SS', not ISO-with-Z.
        const sqlTs = (v) => (typeof v === 'string' && v.includes('T') ? v.slice(0, 19).replace('T', ' ') : v);
        for (const [col, v] of Object.entries({
          title: patch.title, description: patch.description, price_cents: patch.price_cents,
          status: patch.status, reject_reason: patch.reject_reason,
          live_at: patch.live_at ? sqlTs(patch.live_at) : patch.live_at,
          scan_json: patch.scan ? JSON.stringify(patch.scan) : undefined,
        })) {
          if (v !== undefined) { sets.push(`${col} = ?`); vals.push(v); }
        }
        if (sets.length) await pool.query(`UPDATE va_market_listings SET ${sets.join(', ')} WHERE id = ?`, [...vals, Number(id)]);
        return this.getListing(id);
      },
      async getListing(id) {
        const [rows] = await pool.query(`SELECT ${COLS} FROM va_market_listings WHERE id = ? LIMIT 1`, [Number(id)]);
        return rowOut(rows[0]);
      },
      async listBySeller(ws) {
        const [rows] = await pool.query(`SELECT ${COLS} FROM va_market_listings WHERE seller_workspace_id = ? ORDER BY id DESC`, [ws]);
        return rows.map(rowOut);
      },
      async listByStatus(status) {
        const [rows] = await pool.query(`SELECT ${COLS} FROM va_market_listings WHERE status = ? ORDER BY id DESC`, [status]);
        return rows.map(rowOut);
      },
      async slugTaken(ws, slug) {
        const [rows] = await pool.query('SELECT id FROM va_market_listings WHERE seller_workspace_id = ? AND slug = ? LIMIT 1', [ws, slug]);
        return rows.length > 0;
      },
      async insertSale(row) {
        const [res] = await pool.query(
          `INSERT INTO va_market_sales (listing_id, seller_workspace_id, buyer_workspace_id, buyer_user_id, buyer_project_id, gross_cents, platform_fee_cents, seller_net_cents, payment_status, install_report_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [row.listing_id, row.seller_workspace_id, row.buyer_workspace_id, row.buyer_user_id, row.buyer_project_id,
            row.gross_cents, row.platform_fee_cents, row.seller_net_cents, row.payment_status,
            row.install_report ? JSON.stringify(row.install_report) : null]);
        const [rows] = await pool.query('SELECT * FROM va_market_sales WHERE id = ? LIMIT 1', [res.insertId]);
        return saleRowOut(rows[0]);
      },
      async findSale(listingId, buyerWs, projectId) {
        const [rows] = await pool.query(
          'SELECT * FROM va_market_sales WHERE listing_id = ? AND buyer_workspace_id = ? AND buyer_project_id = ? LIMIT 1',
          [Number(listingId), buyerWs, Number(projectId)]);
        return saleRowOut(rows[0]);
      },
      async listSalesWhere(key, ws) {
        const col = key === 'seller_workspace_id' ? 'seller_workspace_id' : 'buyer_workspace_id';
        const [rows] = await pool.query(`SELECT * FROM va_market_sales WHERE ${col} = ? ORDER BY id DESC`, [ws]);
        return rows.map(saleRowOut);
      },
    };
  }

  async function uniqueSlug(ws, title) {
    const base = templateSlug(title);
    let slug = base;
    let n = 2;
    while (await backend.slugTaken(ws, slug)) { slug = `${base}-${n}`; n += 1; }
    return slug;
  }

  function scanGate(doc, step) {
    const scan = scanTemplatePayload(doc);
    if (!scan.ok) {
      throw fail('listing_scan_failed', `a listing that fails the secret/record scan is never ${step}: ${scan.violations.join('; ')}`);
    }
    return { ok: true, at: new Date().toISOString(), step };
  }

  async function ownListingOr404(scope, id) {
    const rec = await backend.getListing(id);
    if (!rec || rec.seller_workspace_id !== scope.workspaceId) {
      throw fail('listing_not_found', 'listing not found in this workspace', 404);
    }
    return rec;
  }

  return {
    isInMemory: Boolean(inMemory && !pool),
    workLogEvents: events,

    async createListing(scope, { kind = 'template', title, description = '', price_cents: priceCents, document: docInput } = {}) {
      assertPrice(priceCents);
      const doc = validateTemplateDocument(clone(docInput));
      scanGate(doc, 'listed');
      const name = str(title, 180) || doc.name;
      if (!name) throw fail('listing_title_required', 'a listing needs a title');
      const slug = await uniqueSlug(scope.workspaceId, name);
      const rec = await backend.insertListing({
        seller_workspace_id: scope.workspaceId, seller_user_id: scope.userId ?? null,
        slug, kind: kind === 'package' ? 'package' : 'template',
        title: name, description: str(description, 1000) || doc.description || '',
        price_cents: priceCents, document: doc, checksum_sha256: doc.checksum_sha256,
        scan: { ok: true, at: new Date().toISOString(), step: 'create' },
        status: 'draft', reject_reason: null, live_at: null,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      });
      await emit({
        workspace_id: scope.workspaceId, project_id: 0, actor_label: 'Agent Market', category: 'market_listing_created',
        summary_text: `Market listing drafted: ${name} (${doc.counts.packages} packages, ${doc.counts.flows} flows, ${doc.counts.sops} SOPs) at ${priceCents} cents`.slice(0, 255),
        verified: ['payload built from the Stage 2 template format', 'secret/record scan passed at create'],
        not_checked: ['the listing is a draft — not submitted, not approved, not purchasable'],
        refs: { listing_id: rec.id, listing_slug: slug },
      });
      return listingMeta(rec);
    },

    async listOwnListings(scope) { return (await backend.listBySeller(scope.workspaceId)).map(listingMeta); },

    async getOwnListing(scope, id) {
      const rec = await backend.getListing(id);
      if (!rec || rec.seller_workspace_id !== scope.workspaceId) return null;
      return listingMeta(rec);
    },

    // The seller's own copy of the artifact (their data, their workspace) —
    // the ONLY payload read outside a purchase, and it never crosses
    // workspaces.
    async getOwnListingDocument(scope, id) {
      const rec = await backend.getListing(id);
      if (!rec || rec.seller_workspace_id !== scope.workspaceId) return null;
      return rec.document;
    },

    async updateListing(scope, id, patch = {}) {
      const rec = await ownListingOr404(scope, id);
      if (rec.status === 'live' || rec.status === 'retired') {
        throw fail('listing_not_editable', `a ${rec.status} listing cannot be edited — retire it and list again so buyers never see a changed artifact under a live price`);
      }
      const next = {};
      if (patch.title !== undefined) next.title = str(patch.title, 180);
      if (patch.description !== undefined) next.description = str(patch.description, 1000);
      if (patch.price_cents !== undefined) { assertPrice(patch.price_cents); next.price_cents = patch.price_cents; }
      const updated = await backend.updateListing(rec.id, { ...next, updated_at: new Date().toISOString() });
      return listingMeta(updated);
    },

    async submitListing(scope, id) {
      const rec = await ownListingOr404(scope, id);
      if (!['draft', 'rejected'].includes(rec.status)) {
        throw fail('listing_not_submittable', `a ${rec.status} listing cannot be submitted — only a draft or a rejected listing goes to curation`);
      }
      scanGate(rec.document, 'submitted');
      const updated = await backend.updateListing(rec.id, {
        status: 'pending', reject_reason: null, scan: { ok: true, at: new Date().toISOString(), step: 'submit' },
        updated_at: new Date().toISOString(),
      });
      await emit({
        workspace_id: scope.workspaceId, project_id: 0, actor_label: 'Agent Market', category: 'market_listing_submitted',
        summary_text: `Market listing submitted for curation: ${rec.title}`.slice(0, 255),
        verified: ['secret/record scan passed at submit'],
        not_checked: ['curation has not reviewed the listing yet'],
        refs: { listing_id: rec.id, listing_slug: rec.slug },
      });
      return listingMeta(updated);
    },

    // Curator paths. The store does not know who is calling — the PLUGIN
    // gates these routes on isMarketCurator. Never wire them to a
    // seller-reachable route.
    async approveListing(id) {
      const rec = await backend.getListing(id);
      if (!rec) throw fail('listing_not_found', 'listing not found', 404);
      if (rec.status !== 'pending') {
        throw fail('listing_not_pending', `only a pending listing can be approved — this one is ${rec.status}`);
      }
      const doc = validateTemplateDocument(clone(rec.document));
      const scan = scanTemplatePayload(doc);
      if (!scan.ok) {
        await backend.updateListing(rec.id, { scan: { ok: false, at: new Date().toISOString(), step: 'approve', violations: scan.violations } });
        throw fail('listing_scan_failed', `approval blocked — the listing now fails the secret/record scan: ${scan.violations.join('; ')}`);
      }
      const updated = await backend.updateListing(rec.id, {
        status: 'live', live_at: new Date().toISOString(), reject_reason: null,
        scan: { ok: true, at: new Date().toISOString(), step: 'approve' },
        updated_at: new Date().toISOString(),
      });
      await emit({
        workspace_id: rec.seller_workspace_id, project_id: 0, actor_label: 'Agent Market', category: 'market_listing_live',
        summary_text: `Market listing approved live by a platform curator: ${rec.title}`.slice(0, 255),
        verified: ['secret/record scan passed at approval', 'checksum verified at approval'],
        not_checked: ['no purchase has tested the install yet'],
        refs: { listing_id: rec.id, listing_slug: rec.slug },
      });
      return listingMeta(updated);
    },

    async rejectListing(id, reason = '') {
      const rec = await backend.getListing(id);
      if (!rec) throw fail('listing_not_found', 'listing not found', 404);
      if (rec.status !== 'pending') {
        throw fail('listing_not_pending', `only a pending listing can be rejected — this one is ${rec.status}`);
      }
      const updated = await backend.updateListing(rec.id, {
        status: 'rejected', reject_reason: str(reason, 500) || 'Rejected by the platform curator',
        updated_at: new Date().toISOString(),
      });
      await emit({
        workspace_id: rec.seller_workspace_id, project_id: 0, actor_label: 'Agent Market', category: 'market_listing_rejected',
        summary_text: `Market listing rejected by a platform curator: ${rec.title} — ${updated.reject_reason}`.slice(0, 255),
        verified: ['the seller can read the rejection reason on the listing'],
        not_checked: [],
        refs: { listing_id: rec.id, listing_slug: rec.slug },
      });
      return listingMeta(updated);
    },

    async retireListing(scope, id) {
      const rec = await ownListingOr404(scope, id);
      if (rec.status === 'retired') return listingMeta(rec);
      const updated = await backend.updateListing(rec.id, { status: 'retired', updated_at: new Date().toISOString() });
      await emit({
        workspace_id: scope.workspaceId, project_id: 0, actor_label: 'Agent Market', category: 'market_listing_retired',
        summary_text: `Market listing retired by its seller: ${rec.title}`.slice(0, 255),
        verified: ['the listing no longer appears in the market and cannot be purchased'],
        not_checked: ['workspaces that already bought it keep their installed copies — a purchase is a snapshot, not a subscription'],
        refs: { listing_id: rec.id, listing_slug: rec.slug },
      });
      return listingMeta(updated);
    },

    // Browse + curation reads: meta only, by design. The payload is not in
    // these rows' output even though the backend row carries it.
    async listLiveListings() { return (await backend.listByStatus('live')).map(listingMeta); },
    async listPendingListings() { return (await backend.listByStatus('pending')).map(listingMeta); },
    async getLiveListing(id) {
      const rec = await backend.getListing(id);
      return rec && rec.status === 'live' ? listingMeta(rec) : null;
    },

    async purchaseListing({ buyerScope, listingId, libraryStore, flowStore, sopExists = null, sopPublish = null } = {}) {
      const rec = await backend.getListing(listingId);
      if (!rec) throw fail('listing_not_found', 'listing not found', 404);
      if (rec.status !== 'live') {
        throw fail('listing_not_live', `only a live listing can be purchased — this one is ${rec.status}`);
      }
      if (rec.seller_workspace_id === buyerScope.workspaceId) {
        throw fail('listing_own_purchase', 'a workspace cannot buy its own listing — its packages are already its own');
      }
      const prior = await backend.findSale(rec.id, buyerScope.workspaceId, buyerScope.projectId);
      if (prior) {
        throw fail('already_purchased', `this workspace already purchased this listing into this project (sale #${prior.id}) — a repeat install into the same project is refused, never double-recorded`, 409);
      }
      // The artifact is re-validated and re-scanned at the moment of
      // purchase: what was clean at approval must still be clean now.
      const doc = validateTemplateDocument(clone(rec.document));
      scanGate(doc, 'installed');
      const split = splitPrice(rec.price_cents);
      const report = await importCompanyTemplate({
        scope: { workspaceId: buyerScope.workspaceId, projectId: buyerScope.projectId, userId: buyerScope.userId ?? null },
        document: doc, libraryStore, flowStore, sopExists, sopPublish,
      });
      const sale = await backend.insertSale({
        listing_id: rec.id, seller_workspace_id: rec.seller_workspace_id,
        buyer_workspace_id: buyerScope.workspaceId, buyer_user_id: buyerScope.userId ?? null,
        buyer_project_id: buyerScope.projectId,
        ...split,
        payment_status: rec.price_cents === 0 ? 'free' : 'pending_collection',
        install_report: report,
        created_at: new Date().toISOString(),
      });
      await emit({
        workspace_id: buyerScope.workspaceId, project_id: buyerScope.projectId, actor_label: 'Agent Market', category: 'market_purchase',
        summary_text: `Purchased market listing: ${rec.title} — ${split.gross_cents} cents (platform fee ${split.platform_fee_cents}, seller net ${split.seller_net_cents}); installed ${report.packages.created.length} packages, ${report.flows.created.length} flows, ${report.sops.created.length} SOPs`.slice(0, 255),
        verified: ['secret/record scan passed at purchase', 'the install report is recorded on the sale'],
        not_checked: ['payment collection is not wired — a paid sale is recorded pending_collection'],
        refs: { listing_id: rec.id, sale_id: sale.id },
      });
      await emit({
        workspace_id: rec.seller_workspace_id, project_id: 0, actor_label: 'Agent Market', category: 'market_sale',
        summary_text: `Market sale: ${rec.title} sold for ${split.gross_cents} cents (platform fee ${split.platform_fee_cents}, your net ${split.seller_net_cents})`.slice(0, 255),
        verified: ['the split is recorded on the sale record'],
        not_checked: ['payment collection is not wired — a paid sale is recorded pending_collection'],
        refs: { listing_id: rec.id, sale_id: sale.id },
      });
      return { sale: saleOut(sale), report };
    },

    async listSalesForSeller(scope) {
      return (await backend.listSalesWhere('seller_workspace_id', scope.workspaceId)).map(saleOut);
    },
    async listPurchasesForBuyer(scope) {
      return (await backend.listSalesWhere('buyer_workspace_id', scope.workspaceId)).map(saleOut);
    },
  };
}
