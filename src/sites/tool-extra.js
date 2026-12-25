// Tabs, actions and page-builder pickers for blogs, stores, webinars, partial survey capture and the AI page drafter (lane 11, part 2).
// Wired into src/tools/crm-sites-builder.js. Members build drafts; only an owner or admin publishes a post, activates a webinar or
// connects a carrier (those checks live in the data layer and in the owner-action list below).
import { q } from '../db.js';
import { can } from '../security.js';
import { fail, idOf } from '../crm/store.js';
import * as BL from './blog.js';
import * as BX from './blog-w54.js';
import { autosaveOf } from './blog-w54.js';
import { BLOG_TEMPLATES, CSV_TEMPLATE, CSV_MAX_ROWS, tocOf, cleanBlogLayout } from './blog-w54-rules.js';
import { parseSettings } from './store.js';
import { jsonForScript } from './rules.js';
import * as C from './commerce.js';
import * as WB from './webinars.js';
import { WEBINAR_TABS, webinarTabCounts, filterWebinars } from './webinar-rules.js';
import { config } from '../config.js';
import { draftPages } from './ai-site.js';
import { importWordPress as _unused } from './blog.js';
import { carrierStatus, CARRIER_KINDS } from './carriers.js';
import { processor } from './pay-adapter.js';
import * as SW from './store-w65.js';
import * as RW from './store-w65-rules.js';

void _unused;
export const extraTabs = [['blogs', 'Blogs'], ['stores', 'Stores'], ['webinars', 'Webinars']];
export const extraOwnerActions = ['save-carrier', 'delete-carrier', 'archive-webinar', 'moderate-comment', 'reply-comment', 'purge-post', 'save-blog-layout', 'start-feed-campaign', 'save-pickup', 'moderate-store-review', 'bulk-edit-products'];
export const extraDone = {
  'save-post': 'Post saved.', 'delete-post': 'Post deleted.', 'save-category': 'Category saved.', 'delete-category': 'Category deleted.',
  'import-post-url': 'Post imported as a draft. Read it over before you publish.', 'import-wp': 'WordPress content imported as drafts.',
  'save-product': 'Product saved.', 'archive-product': 'Product removed.', 'save-variant': 'Option saved.', 'delete-variant': 'Option removed.', 'add-media': 'Picture added.', 'delete-media': 'Picture removed.',
  'save-profile': 'Shipping profile saved.', 'delete-profile': 'Shipping profile removed.', 'save-zone': 'Zone saved.', 'delete-zone': 'Zone removed.', 'save-rate': 'Rate saved.', 'delete-rate': 'Rate removed.',
  'save-carrier': 'Carrier saved. Carriers that need a key stay switched off.', 'delete-carrier': 'Carrier removed.', 'save-upsell': 'Upsell saved.', 'delete-upsell': 'Upsell removed.',
  'import-shopify': 'Products imported as drafts.', 'order-status': 'Order updated.', 'save-webinar': 'Webinar saved.', 'archive-webinar': 'Webinar removed.',
  'save-author': 'Author saved.', 'delete-author': 'Author removed.', 'moderate-comment': 'Comment updated.', 'reply-comment': 'Reply posted.', 'restore-post': 'Post restored as a draft.', 'purge-post': 'Post deleted for good.',
  'preview-csv': 'Checked. Nothing is saved until you press Import.', 'import-csv': (r) => `Imported ${r.imported} post${r.imported === 1 ? '' : 's'} as ${r.scheduled ? `${r.scheduled} scheduled and the rest ` : ''}drafts${r.skipped ? `; ${r.skipped} row${r.skipped === 1 ? '' : 's'} skipped` : ''}.`, 'export-csv': 'Export ready below.',
  'autosave-post': 'Auto-saved.', 'save-blog-layout': 'Blog layout saved. Publish the site to put it live.', 'start-feed-campaign': (r) => (r.auto_send ? 'Feed campaign on. New posts are emailed automatically once your email sending is on.' : 'Feed campaign on. Each new post makes a draft email for you to read and send.'),
  'set-partial': 'Saved.', 'ai-draft': 'Draft pages made. Read them over before you publish.',
  'bulk-edit-products': (r) => (r.preview ? `Check the ${r.changes.length} change${r.changes.length === 1 ? '' : 's'} below. Nothing is saved until you confirm.` : `Saved. ${r.changed} product${r.changed === 1 ? '' : 's'} changed${r.unchanged ? `, ${r.unchanged} left as they were` : ''}.`), 'save-pickup': 'Pickup saved. Publish the site to put it live.', 'moderate-store-review': 'Review updated.',
};

export function extraActions(ctx) {
  void ctx;
  return {
    'save-post': (x, s) => BL.savePost(s, x), 'delete-post': (x, s) => BL.deletePost(s, x), 'save-category': (x, s) => BL.saveCategory(s, x), 'delete-category': (x, s) => BL.deleteCategory(s, x),
    'import-post-url': (x, s) => BL.importPostFromUrl(s, x), 'import-wp': (x, s) => BL.importWordPress(s, { ...x, include_pages: x.include_pages === '1' }),
    'save-product': (x, s) => C.saveProduct(s, x), 'archive-product': (x, s) => C.archiveProduct(s, x), 'save-variant': (x, s) => C.saveVariant(s, x), 'delete-variant': (x, s) => C.deleteVariant(s, x),
    'add-media': (x, s) => C.addMedia(s, x), 'delete-media': (x, s) => C.deleteMedia(s, x),
    'save-profile': (x, s) => C.saveProfile(s, x), 'delete-profile': (x, s) => C.deleteProfile(s, x), 'save-zone': (x, s) => C.saveZone(s, x), 'delete-zone': (x, s) => C.deleteZone(s, x),
    'save-rate': (x, s) => C.saveRate(s, x), 'delete-rate': (x, s) => C.deleteRate(s, x), 'save-carrier': (x, s) => C.saveCarrier(s, x), 'delete-carrier': (x, s) => C.deleteCarrier(s, x),
    'save-upsell': (x, s) => C.saveUpsell(s, x), 'delete-upsell': (x, s) => C.deleteUpsell(s, x), 'import-shopify': (x, s) => C.importShopify(s, x), 'order-status': (x, s) => C.setOrderStatus(s, x),
    'save-webinar': (x, s) => WB.saveWebinar(s, x), 'archive-webinar': (x, s) => WB.archiveWebinar(s, x),
    'save-author': (x, s) => BX.saveAuthor(s, x), 'delete-author': (x, s) => BX.deleteAuthor(s, x), 'moderate-comment': (x, s) => BX.moderateComment(s, x), 'reply-comment': (x, s) => BX.replyToComment(s, x),
    'restore-post': (x, s) => BL.restorePost(s, x), 'purge-post': (x, s) => BL.purgePost(s, x), 'preview-csv': (x, s) => BX.previewPostsCsv(s, x), 'import-csv': (x, s) => BX.importPostsCsv(s, x),
    'export-csv': async (x, s) => ({ csv: await BX.exportPostsCsv(s, x.site_id) }), 'autosave-post': (x, s) => BX.autosavePost(s, x), 'save-blog-layout': (x, s) => BX.saveBlogLayout(s, x), 'start-feed-campaign': (x, s) => BX.startFeedCampaign(s, x),
    'set-partial': async (x, s) => {
      const r = await q("UPDATE crm_forms SET partial_capture=? WHERE token=? AND workspace_id=? AND project_id=? AND form_type IN ('survey','quiz')", [x.partial_capture === '1' ? 1 : 0, String(x.form_token || ''), s.workspaceId, s.projectId]);
      if (!r.affectedRows) fail(404, 'Survey not found');
      return { ok: true };
    },
    'ai-draft': (x, s) => draftPages(s, { site_id: x.site_id, brief: x.brief, pages: x.pages }),
    // W6.5 (flags default off): unregistered when the flag is off, so the action is refused as unknown.
    ...(config.crm.storeBulkEdit ? { 'bulk-edit-products': (x, s) => SW.bulkEditProducts(s, x) } : {}),
    ...(config.crm.storePickup ? { 'save-pickup': (x, s) => SW.savePickup(s, x) } : {}),
    ...(config.crm.storeReviews ? { 'moderate-store-review': (x, s) => SW.moderateReview(s, x) } : {}),
  };
}

export async function extraTabData(tab, scope, ctx) {
  const query = ctx?.req?.query || {};
  if (tab === 'webinars') {
    const all = await WB.listWebinars(scope);
    const edit = query.webinar ? await WB.getWebinar(scope, query.webinar).catch(() => null) : null;
    const stats = query.stats ? await WB.webinarStats(scope, query.stats).catch(() => null) : null;
    if (!config.crm.webinarTabs) return { webinars: all, editWebinar: edit, webinarStats: stats, canActivate: scope.admin };
    // GHL parity W8.6 D-A5-110 (flag CRM_WEBINAR_TABS): Live / On-demand / Recurring tabs with counts, and a status quick filter.
    const wtab = WEBINAR_TABS.includes(query.wtab) ? query.wtab : 'all';
    const wstatus = ['active', 'draft'].includes(query.wstatus) ? query.wstatus : '';
    return { webinars: filterWebinars(all, wtab, wstatus), webinarTabCounts: webinarTabCounts(all), wtab, wstatus, editWebinar: edit, webinarStats: stats, canActivate: scope.admin };
  }
  if (tab === 'embeds') {
    const surveys = await q("SELECT token, title, partial_capture FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1 AND form_type IN ('survey','quiz') ORDER BY title LIMIT 100", [scope.workspaceId, scope.projectId]);
    return { surveys };
  }
  return {};
}

// Data for one site's detail page, by kind.
export async function extraSiteData(site, scope, query) {
  const out = { aiReady: false, carrierKinds: CARRIER_KINDS };
  try { out.aiReady = (await import('../integrations/claude.js')).isConfigured(); } catch { out.aiReady = false; }
  if (site.kind === 'blog' || site.kind === 'website') {
    out.posts = await BL.listPosts(scope, site.id);
    out.categories = await BL.listCategories(scope, site.id);
    out.editPost = query.post ? await BL.getPost(scope, query.post).catch(() => null) : null;
    out.autosave = out.editPost ? autosaveOf(out.editPost) : null;
    out.autosaveJson = out.autosave ? jsonForScript(out.autosave.fields) : '';
    out.authors = await BX.listAuthors(scope, site.id);
    out.trash = await BL.listTrash(scope, site.id);
    out.commentFilter = ['pending', 'approved', 'spam'].includes(query.cstatus) ? query.cstatus : '';
    out.comments = await BX.listComments(scope, { site_id: site.id, status: out.commentFilter });
    out.pendingComments = await BX.pendingCommentCount(scope, site.id);
    out.feed = await BX.feedStatus(scope, site.id);
    out.layout = cleanBlogLayout(parseSettings(site.settings).blog);
    out.layoutTemplates = BLOG_TEMPLATES; out.csvTemplate = CSV_TEMPLATE; out.csvMaxRows = CSV_MAX_ROWS;
    out.previewToc = out.editPost ? tocOf(out.editPost.body || '') : [];
  }
  if (site.kind === 'store' || site.kind === 'funnel') {
    out.products = await C.listProducts(scope, site.id);
    out.shipping = await C.listShipping(scope);
    out.siteShippingZipZones = config.crm.siteShippingZipZones;
    out.carriers = (await C.listCarriers(scope)).map((c) => ({ ...c, ...carrierStatus(c) }));
    out.upsells = await C.listUpsells(scope, site.id);
    out.orders = await C.listOrders(scope, site.id);
    if (config.crm.storeProductDims) out.storeDims = true; // W6.4 D-A4-039: the product form shows length, width, height
    if (config.crm.storePackingSlip) out.packingSlip = true; // W6.4 D-A4-043: each order links to its packing slip
    out.editProduct = query.product ? await C.getProduct(scope, query.product).catch(() => null) : null;
    out.cardProcessor = processor().configured() ? processor().name : '';
    // W6.5 (flags default off): nothing is added to the data when the flags are off.
    if (config.crm.storeBulkEdit || config.crm.storePickup || config.crm.storeReviews) {
      out.storeW65 = { bulkEdit: !!config.crm.storeBulkEdit, bulkRows: config.crm.storeBulkEdit ? out.products.slice(0, 200) : [],
        pickup: config.crm.storePickup ? RW.pickupOf(parseSettings(site.settings)) : null,
        reviews: config.crm.storeReviews ? await SW.listStoreReviews(scope, site.id) : null };
    }
  }
  return out;
}

export async function extraRefOptions(scope) {
  const products = await q("SELECT p.id, p.name, s.name AS site FROM site_products p JOIN site_sites s ON s.id=p.site_id AND s.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL ORDER BY p.name LIMIT 300", [scope.workspaceId, scope.projectId]);
  const webinars = await q('SELECT id, title FROM site_webinars WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY title LIMIT 100', [scope.workspaceId, scope.projectId]);
  const prods = products.map((p) => ({ value: String(p.id), label: `${p.name} (${p.site})` }));
  return { product: prods, products: prods, webinar: webinars.map((w) => ({ value: String(w.id), label: w.title })) };
}
void can; void idOf;
