// Factory × GTM merge (Dec 24, 2026) — the launch bridge. One pipeline,
// one lineage: an App Factory idea's LAUNCH stage is a GTM campaign,
// created here, in the main store, carrying the idea's id on its own
// row (migration 932). The idea row in the factory store points back
// (campaign_id) and its stage advances to 'launch'. There is no second
// campaign system and no cross-system link to keep in sync — the
// campaign IS the launch stage of the same record lineage, and the GTM
// engine (layers, runners, draft-send) operates on it unchanged.
//
// Exactly-once across the two stores, in this order:
//   1. If the idea already names a campaign that exists in scope,
//      return it — a re-launch is a read, never a second campaign.
//   2. Else if a campaign already carries this idea's lineage (a prior
//      launch died between creating the campaign and writing the idea
//      back), adopt it: complete the write-back, return it.
//   3. Else create the campaign FIRST (lineage on its row), then write
//      the idea back. A crash between the two lands in case 2 on the
//      next call, so the pair can never fork into two campaigns.
import { fail } from '../crm/store.js';
import * as gtmStore from './store.js';
import * as factory from '../apps/factory-store.js';

// The idea side of the bridge lives behind the factory tool's store
// contract — getIdea / setIdeaCampaign / setIdeaStage, awaited either
// way — so launch works against whichever backend the tool resolved:
// the app's SQLite file (Phase 6.1) or the server-side DB store
// (migration 931, the production shape). The default is the file store,
// Phase 6.1 behavior; the apps/factory tool passes its resolved store.
const fileStore = {
  getIdea: (id) => factory.getIdea(id),
  setIdeaCampaign: (id, campaignId) => factory.setIdeaCampaign(id, campaignId),
  setIdeaStage: (id, stage) => factory.setIdeaStage(id, stage),
};

export async function launchIdea(s, { ideaId, specId = null, name = null, productName = null } = {}, store = fileStore) {
  // Factory-store errors (not configured / not found / unavailable)
  // propagate with their codes: the factory tool maps them to the
  // honest 'needs' state, exactly like its other actions.
  const idea = await store.getIdea(ideaId);
  if (!idea) fail(404, `No idea #${ideaId} in the Idea to Launch pipeline.`);

  if (idea.campaign_id) {
    const existing = await gtmStore.campaignSummary(s, idea.campaign_id);
    if (existing) {
      if (existing.factoryIdeaId !== idea.id) {
        // The idea names a campaign that does not carry its lineage
        // (e.g. linked by hand in the app before the merge): adopt the
        // named campaign as the launch stage only when it is unclaimed,
        // never steal another idea's stage.
        if (existing.factoryIdeaId != null) {
          fail(409, `Idea #${idea.id} names campaign #${existing.id}, but that campaign is the launch stage of idea #${existing.factoryIdeaId}. Nothing was written.`);
        }
        await gtmStore.setCampaignLineage(s, existing.id, { factoryIdeaId: idea.id, factorySpecId: specId });
      }
      if (idea.stage !== 'launch') await store.setIdeaStage(idea.id, 'launch');
      return { campaignId: existing.id, created: false, idea: { ...idea, stage: 'launch' } };
    }
  }

  const byLineage = await gtmStore.campaignForFactoryIdea(s, idea.id);
  if (byLineage) {
    await store.setIdeaCampaign(idea.id, byLineage.id);
    const updated = await store.setIdeaStage(idea.id, 'launch');
    return { campaignId: byLineage.id, created: false, idea: updated || { ...idea, campaign_id: byLineage.id, stage: 'launch' } };
  }

  const { id } = await gtmStore.createCampaign(s, {
    name: name || idea.title,
    productName: productName || null,
    factoryIdeaId: idea.id,
    factorySpecId: specId,
  });
  await store.setIdeaCampaign(idea.id, id);
  const updated = await store.setIdeaStage(idea.id, 'launch');
  return { campaignId: id, created: true, idea: updated || { ...idea, campaign_id: id, stage: 'launch' } };
}
