// Apps > App Factory — Idea to Launch (Phase 6.1, 2026-12-24): the work
// records of the Idea to Launch app (ideas pipeline, build specs, phases
// board) as a real catalog tool. Two stores, one record shape:
//   - FACTORY_DB_PATH set → the app's OWN SQLite file
//     (src/apps/factory-store.js), Phase 6.1 behavior, unchanged;
//   - otherwise → the server-side DB store (migration 931,
//     src/apps/factory-db-store.js), scoped to the call's workspace +
//     project. This is the production shape: the app.db file lives on the
//     Muse VM, the deployed host cannot reach it, and until the DB store
//     landed the tool could only answer `needs` there. The board that
//     lives in the file moves over once, via
//     scripts/import-factory-board.mjs.
//   - neither available → an honest `needs` state; records are never
//     fabricated.
//
// Actions (spec id 6, §2):
//   reads:  listideas · getidea (id) · listspecs · listitems (kind filter)
//   writes: createspec (title, content, idea_id?) · updatespec (id, patch)
//           createitem (kind, title, body?, status?, meta?)
//           updateitem (id, patch)
//           launch (idea_id, spec_id?, name?, product_name?) — Factory ×
//           GTM merge (Dec 24, 2026): the idea's launch stage IS a GTM
//           campaign in the same lineage (src/gtm/launch.js); exactly-
//           once, so re-launching returns the existing campaign.
// Writes ride the run=true contract like every tool: the dispatcher's brief
// guard and the policy gateway apply unchanged (writes classify Tier 2 in
// src/harness/policy.js). There are deliberately no delete actions.
import { registerTool } from './registry.js';
import * as factory from '../apps/factory-store.js';
import * as factoryDb from '../apps/factory-db-store.js';
import { launchIdea } from '../gtm/launch.js';
import * as CP from '../harness/change-packets.js'; // Phase 6.4: native change packets (Lane B)

const READ_ACTIONS = new Set(['listideas', 'getidea', 'listspecs', 'listitems', 'listpackets', 'getpacket']);
const WRITE_ACTIONS = new Set(['createspec', 'updatespec', 'createitem', 'updateitem', 'launch', 'filepacket', 'updatepacket']);

// Resolves the store for this call. Both backends expose the same method
// set and record shapes; the file backend is synchronous, the DB backend
// async — callers await either.
async function storeFor(ctx) {
  const fileConfigured = !!factory.factoryDbPath();
  const backend = factoryDb.pickFactoryBackend({
    fileConfigured,
    dbAvailable: fileConfigured ? false : await factoryDb.factoryDbAvailable(),
  });
  if (backend === 'file') {
    return {
      listIdeas: () => factory.listIdeas(),
      getIdea: (id) => factory.getIdea(id),
      listSpecs: () => factory.listSpecs(),
      createSpec: (a) => factory.createSpec(a),
      updateSpec: (id, p) => factory.updateSpec(id, p),
      listItems: (k) => factory.listItems(k),
      createItem: (a) => factory.createItem(a),
      updateItem: (id, p) => factory.updateItem(id, p),
      setIdeaCampaign: (id, campaignId) => factory.setIdeaCampaign(id, campaignId),
      setIdeaStage: (id, stage) => factory.setIdeaStage(id, stage),
    };
  }
  if (backend === 'db') {
    const scope = { workspaceId: ctx.project.workspace_id ?? ctx.workspace?.id, projectId: ctx.project.id };
    return {
      listIdeas: () => factoryDb.listIdeas(scope),
      getIdea: (id) => factoryDb.getIdea(scope, id),
      listSpecs: () => factoryDb.listSpecs(scope),
      createSpec: (a) => factoryDb.createSpec(scope, a),
      updateSpec: (id, p) => factoryDb.updateSpec(scope, id, p),
      listItems: (k) => factoryDb.listItems(scope, k),
      createItem: (a) => factoryDb.createItem(scope, a),
      updateItem: (id, p) => factoryDb.updateItem(scope, id, p),
      setIdeaCampaign: (id, campaignId) => factoryDb.setIdeaCampaign(scope, id, campaignId),
      setIdeaStage: (id, stage) => factoryDb.setIdeaStage(scope, id, stage),
    };
  }
  return null;
}

// Phase 6.4 board wiring: every board item reads with its change-packet
// summary ({count, open}) attached, so the board shows Lane-B filings on
// the item they answer. Defensive by design — a packet-store hiccup must
// never break the board read; items read without summaries instead.
async function withPacketSummaries(ctx, items) {
  if (!Array.isArray(items) || !items.length) return items;
  const map = await CP.packetSummariesForItems(ctx.workspace.id, ctx.project.id, items.map((i) => i.id)).catch(() => new Map());
  if (!map.size) return items;
  return items.map((i) => (map.has(Number(i.id)) ? { ...i, change_packets: map.get(Number(i.id)) } : i));
}

registerTool('apps/factory', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Choose a project first. Factory work records are read and written in a project scope.' };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  // Read actions arrive in query.mode on run=false calls (the dispatcher's
  // read-action channel: toQuery strips `action` from read calls); writes
  // arrive as action with run=true.
  const action = String(field('action') || query.mode || field('mode') || '').toLowerCase();
  // Argument-shape refusals come before any store access, as in Phase 6.1.
  if (action && !READ_ACTIONS.has(action) && !WRITE_ACTIONS.has(action)) {
    return { state: 'error', statusCode: 400, message: `Unknown apps/factory action '${action}'. Reads: listideas, getidea, listspecs, listitems, listpackets, getpacket. Writes: createspec, updatespec, createitem, updateitem, launch, filepacket, updatepacket.` };
  }
  if (WRITE_ACTIONS.has(action) && !ctx.input?.run) {
    return { state: 'error', statusCode: 400, message: `${action} is a write: send "run": true (API keys also pass a brief_receipt from harness/brief for the same project and session). Nothing was changed.` };
  }
  try {
    const store = await storeFor(ctx);
    if (!store) {
      return {
        state: 'needs',
        message: 'The factory work-record store is not configured on this host: FACTORY_DB_PATH is unset and the server-side factory tables are unavailable.',
        needs: { what: 'the server-side factory store (migration 931 applied), or FACTORY_DB_PATH pointing at the Idea to Launch app store (app.db)', envVar: 'FACTORY_DB_PATH' },
      };
    }
    if (!action) {
      return {
        state: 'ok',
        ideas: await store.listIdeas(),
        specs: await store.listSpecs(),
        items: await store.listItems(),
        computed: 'The Idea to Launch app\'s work records (ideas, specs, board items) — the same records the app shows. Actions: listideas, getidea, listspecs, listitems, listpackets, getpacket (reads); createspec, updatespec, createitem, updateitem, launch, filepacket, updatepacket (writes, run=true).',
      };
    }
    if (READ_ACTIONS.has(action)) {
      if (action === 'listideas') return { state: 'ok', ideas: await store.listIdeas() };
      if (action === 'listspecs') return { state: 'ok', specs: await store.listSpecs() };
      if (action === 'listitems') {
        const kind = field('kind') ? String(field('kind')) : null;
        if (kind && !factory.ITEM_KINDS.includes(kind)) return { state: 'error', statusCode: 400, message: `Unknown item kind '${kind}'. Kinds: ${factory.ITEM_KINDS.join(', ')}.` };
        return { state: 'ok', items: await withPacketSummaries(ctx, await store.listItems(kind)) };
      }
      // Phase 6.4 reads: the project's change packets (optionally one
      // item's), and a single packet by id — project-checked, so a packet
      // from another project is a 404 here, never a leak.
      if (action === 'listpackets') {
        const packets = await CP.listPackets(ctx.workspace.id, { projectId: ctx.project.id, itemId: Number(field('item_id') ?? field('id') ?? 0) || null, state: field('state') || null });
        return { state: 'ok', packets };
      }
      if (action === 'getpacket') {
        const packet = await CP.getPacket(ctx.workspace.id, Number(field('id') ?? field('packet_id') ?? 0) || null);
        if (!packet || Number(packet.project_id) !== Number(ctx.project.id)) return { state: 'empty', statusCode: 404, message: `No change packet #${field('id') ?? field('packet_id')} in this project.` };
        return { state: 'ok', packet };
      }
      const idea = await store.getIdea(field('id') ?? field('idea_id'));
      if (!idea) return { state: 'empty', statusCode: 404, message: `No idea #${field('id') ?? field('idea_id')} in the Idea to Launch pipeline.` };
      return { state: 'ok', idea };
    }
    if (WRITE_ACTIONS.has(action)) {
      if (action === 'createspec') {
        const spec = await store.createSpec({ title: field('title'), content: field('content'), idea_id: field('idea_id') ?? null });
        return { state: 'ok', spec, flash: `Spec #${spec.id} saved to the Idea to Launch app.` };
      }
      if (action === 'updatespec') {
        const spec = await store.updateSpec(field('id') ?? field('spec_id'), { title: field('title'), content: field('content'), idea_id: field('idea_id') });
        if (!spec) return { state: 'empty', statusCode: 404, message: `No spec #${field('id') ?? field('spec_id')} to update.` };
        return { state: 'ok', spec, flash: `Spec #${spec.id} updated.` };
      }
      if (action === 'createitem') {
        const item = await store.createItem({ kind: field('kind'), title: field('title'), body: field('body') ?? '', status: field('status') ?? 'todo', meta: field('meta') ?? '{}' });
        return { state: 'ok', item, flash: `Board item #${item.id} added (${item.kind}).` };
      }
      if (action === 'launch') {
        // The launch bridge reads/writes the idea through THIS call's
        // resolved store, so it works on the DB backend (the production
        // shape) exactly as on the app's file.
        const scope = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id };
        const out = await launchIdea(scope, {
          ideaId: field('idea_id') ?? field('id'),
          specId: field('spec_id') ?? null,
          name: field('name') || null,
          productName: field('product_name') || null,
        }, store);
        return {
          state: 'ok', campaign_id: out.campaignId, created: out.created, idea: out.idea,
          flash: out.created
            ? `Idea #${out.idea.id} launched: campaign #${out.campaignId} is its launch stage — the GTM layers, runners and draft-send all work on that one record.`
            : `Idea #${out.idea.id} is already launched — campaign #${out.campaignId} is its launch stage. Nothing duplicated.`,
        };
      }
      // Phase 6.4 writes: file a Lane-B change packet on a board item,
      // or move a packet through its state machine. filepacket returns
      // the item alongside the packet so the dispatcher's work-item
      // stamp lands on the item the packet answers.
      if (action === 'filepacket') {
        const out = await CP.filePacket(ctx.workspace.id, {
          projectId: ctx.project.id,
          itemId: Number(field('item_id') ?? field('id') ?? 0) || null,
          specId: Number(field('spec_id') ?? 0) || null,
          specDelta: field('spec_delta'),
          patchDescription: field('patch_description'),
          verificationPlan: field('verification_plan'),
          evidence: field('evidence') ?? [],
          actor: {
            user_id: ctx.req?.auth?.apiKeyId ? null : ctx.user?.id ?? null,
            api_key_id: ctx.req?.auth?.apiKeyId ?? null,
            via: ctx.req?.auth?.via ?? null,
            session_label: field('session') || field('session_label') || null,
          },
        });
        return { state: 'ok', packet: out.packet, item: out.item, flash: `Change packet #${out.packet.id} filed on board item #${out.packet.item_id} (state: filed) — a Lane-B filing; a repo-capable builder works it under the normal merge/deploy gates.` };
      }
      if (action === 'updatepacket') {
        const out = await CP.updatePacketState(ctx.workspace.id, Number(field('packet_id') ?? field('id') ?? 0) || null, { state: field('state'), note: field('note') });
        return { state: 'ok', packet: out.packet, item: out.item || undefined, flash: `Change packet #${out.packet.id} is now ${out.packet.state}.` };
      }
      const item = await store.updateItem(field('id') ?? field('item_id'), { title: field('title'), body: field('body'), status: field('status'), sort: field('sort'), meta: field('meta') });
      if (!item) return { state: 'empty', statusCode: 404, message: `No board item #${field('id') ?? field('item_id')} to update.` };
      return { state: 'ok', item, flash: `Board item #${item.id} updated.` };
    }
  } catch (e) {
    if (e.code === 'invalid_args') return { state: 'error', statusCode: 400, message: `App Factory: ${e.message}` };
    if (e.code === 'not_found') return { state: 'error', statusCode: 404, message: `App Factory: ${e.message}` };
    if (e.code === 'invalid_packet_transition') return { state: 'error', statusCode: 409, message: `App Factory: ${e.message}` };
    if (e.code === 'factory_store_not_configured' || e.code === 'factory_store_not_found' || e.code === 'factory_store_unavailable') {
      return { state: 'needs', message: e.message, needs: { what: 'FACTORY_DB_PATH pointing at the Idea to Launch app store (app.db)', envVar: 'FACTORY_DB_PATH' } };
    }
    if (e.statusCode) return { state: 'error', statusCode: e.statusCode, message: `App Factory: ${e.message}` };
    return { state: 'error', message: `App Factory: ${e.message}` };
  }
});
