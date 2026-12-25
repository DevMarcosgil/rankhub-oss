// Sites > Funnels, Websites, Analytics, Domains, Timers, Saved sections, Audit log, and the Page builder (GHL parity wave 2,
// lane 11), laid out like GoHighLevel's Sites area with our own words. Members build and edit drafts; only an owner or admin
// publishes, connects a domain, makes a share link, or adds tracking code.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q } from '../db.js';
import { config } from '../config.js';
import * as S from '../sites/store.js';
import * as AB from '../sites/ab.js';
import * as D from '../sites/domains.js';
import * as T from '../sites/timers.js';
import * as W from '../sites/w53.js';
import { COMMON_FIELDS } from '../sites/w53-rules.js';
import * as A from '../sites/analytics.js';
import { pieSvg } from '../sites/analytics-rules.js';
import { templatesFor, TEMPLATES } from '../sites/templates.js';
import { ELEMENTS, headingOutline, parseContent, FONTS, walkElements } from '../sites/blocks.js';
import { navFromText, navToText } from '../sites/nav-text.js';
import { pageFromUrl } from '../sites/import-html.js';
import { jsonForScript } from '../sites/rules.js';
import { cleanEmbedOptions, embedSnippet, LAYOUTS, TRIGGERS } from '../sites/embed.js';
import { extraTabs, extraActions, extraOwnerActions, extraTabData, extraDone, extraRefOptions, extraSiteData } from '../sites/tool-extra.js';

const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, admin: can(ctx.req.auth, 'admin') });
const ADMIN_ACTIONS = new Set(['publish-site', 'unpublish-site', 'share-link', 'add-domain', 'verify-domain', 'domain-dns-auto', 'assign-domain', 'remove-domain', 'stop-test', 'archive-site', ...extraOwnerActions]);
const DONE = {
  'create-site': 'Created. Nothing is public until an owner or admin publishes it.', 'update-site': 'Saved.', 'save-settings': 'Settings saved. Publish the site to put them live.', 'archive-site': 'Moved to the archive.', 'duplicate-site': 'Copied as a draft.',
  'publish-site': 'Published. The pages are live now.', 'unpublish-site': 'Taken offline.', 'share-link': 'Share link made. Copy it now: it is shown once.',
  'create-page': 'Page added.', 'update-page': 'Saved.', 'delete-page': 'Page deleted.', 'move-page': 'Moved.', 'import-page': 'Page imported as a draft.', 'import-url': 'Page imported as a draft. Check it over before publishing.',
  'save-page': 'Saved. Publish the site to put the change live.', 'save-variant': 'Variation saved.', 'save-section': 'Saved to the library.', 'delete-section': 'Removed from the library.', 'insert-saved': 'Section added to the page.',
  'ab-start': 'Split test started.', 'ab-add': 'Variation added.', 'ab-remove': 'Variation removed.', 'ab-weights': 'Shares saved.', 'stop-test': 'Test stopped.',
  'add-domain': 'Domain added. Add the DNS record below, then press Check.', 'verify-domain': 'Checked.', 'domain-dns-auto': 'Records pushed to your DNS host. Give DNS a few minutes, then press Check.', 'assign-domain': 'Saved.', 'remove-domain': 'Domain removed.',
  'save-timer': 'Timer saved.', 'archive-timer': 'Timer removed.',
  'autosave-page': 'Auto-saved.', 'restore-version': 'That version is back as the draft. The draft it replaced is kept in the history.', 'save-element': 'Element saved to the library.', 'insert-element': 'Element added to the page.', 'delete-element': 'Element removed from the library.',
  'pageview-link': (r) => `Link made. A visit through it raises the pageview trigger for that contact: ${r.url}`, 'upload-font': 'Font added. Use its name in the Font box of any element, then publish the site.', 'delete-font': 'Font removed.', ...extraDone,
};

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (ADMIN_ACTIONS.has(action) && !can(req.auth, 'admin')) return { action, statusCode: 403, error: 'Only an owner or admin can do this.' };
  if (!can(req.auth, 'write')) return { action, statusCode: 403, error: 'Your role is read-only.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = typeof DONE[done.action] === 'function' ? DONE[done.action](done.result) : (DONE[done.action] || 'Saved.'); const to = back(done.action, done.result); if (to) vm.redirect = to; }
  return vm;
}
const TABS = [['funnels', 'Funnels'], ['websites', 'Websites'], ...extraTabs, ['analytics', 'Analytics'], ['domains', 'Domains'], ['timers', 'Countdown timers'], ['embeds', 'Form embeds'], ['sections', 'Saved sections'], ['audit', 'Audit log']];
const KIND_OF = { funnels: 'funnel', websites: 'website', blogs: 'blog', stores: 'store', webinars: 'webinar' };

function head(ctx, tab, title = 'Sites') {
  return {
    title,
    tabs: [
      { label: 'Forms', href: link(ctx, '/crm/forms'), active: false }, { label: 'Surveys', href: link(ctx, '/crm/forms', { tab: 'surveys' }), active: false },
      ...TABS.map(([k, l]) => ({ label: l, href: link(ctx, '/crm/sites', { tab: k }), active: tab === k })),
      { label: 'QR Codes', href: link(ctx, '/crm/qr-codes'), active: false }, { label: 'URL Redirects', href: link(ctx, '/crm/url-redirects'), active: false },
    ],
    actions: [],
  };
}
const publicUrl = (site) => `${String(config.appUrl || '').replace(/\/+$/, '')}/site/${site.slug}`;

const pageKinds = ['page', 'optin', 'sales', 'order', 'upsell', 'thanks', 'webinar_reg', 'webinar_room', 'webinar_replay'];

const guard = (fn) => async (ctx) => { try { return await fn(ctx); } catch (e) { if (e.crm) return { state: 'error', message: e.message, statusCode: e.statusCode || 400 }; throw e; } };

registerTool('crm/sites', guard(async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Sites belong to a project (one per brand).' };
  const req = ctx.req; const b = req.query; const s = scopeOf(ctx);
  const vm = { state: 'ok', view: 'crm-sites-hub', headStyle: 'crm', source: { name: 'RankHub (own records and own page logs)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const done = await perform(ctx, {
    'create-site': (x, sc) => S.createSite(sc, x),
    'update-site': (x, sc) => S.updateSite(sc, { site_id: x.site_id, name: x.name, slug: x.slug, folder: x.folder }),
    'save-settings': (x, sc) => S.updateSite(sc, { site_id: x.site_id, settings: siteSettingsFromForm(x, sc) }),
    'archive-site': (x, sc) => S.archiveSite(sc, x),
    'duplicate-site': (x, sc) => S.duplicateSite(sc, x),
    'publish-site': (x, sc) => S.publishSite(sc, x),
    'unpublish-site': (x, sc) => S.unpublishSite(sc, x),
    'share-link': (x, sc) => S.makeShareLink(sc, x),
    'create-page': (x, sc) => S.createPage(sc, x),
    'update-page': (x, sc) => S.updatePageMeta(sc, x),
    'delete-page': (x, sc) => S.deletePage(sc, x),
    'move-page': (x, sc) => S.movePage(sc, x),
    'import-page': (x, sc) => S.importPage(sc, { site_id: x.site_id, document: x.document }),
    'import-url': async (x, sc) => { const p = await pageFromUrl(x.url); return S.importContent(sc, { site_id: x.site_id, title: p.title, content: p.content }); },
    'save-section': (x, sc) => S.saveSection(sc, x),
    'delete-section': (x, sc) => S.deleteSaved(sc, x),
    'ab-start': (x, sc) => AB.startTest(sc, x),
    'ab-add': (x, sc) => AB.addVariant(sc, x),
    'ab-remove': (x, sc) => AB.removeVariant(sc, x),
    'ab-weights': (x, sc) => AB.setWeights(sc, { page_id: x.page_id, weights: { B: x.w_B, C: x.w_C, D: x.w_D } }),
    'stop-test': (x, sc) => AB.stopTest(sc, x),
    'add-domain': (x, sc) => D.addDomain(sc, x),
    'verify-domain': (x, sc) => D.verifyDomain(sc, x),
    'domain-dns-auto': (x, sc) => D.addRecordsForMe(sc, x), // Batch R2 GHL-129: create the domain's DNS records at the connected host
    'assign-domain': (x, sc) => D.assignDomain(sc, x),
    'remove-domain': (x, sc) => D.removeDomain(sc, x),
    'upload-font': (x, sc) => W.uploadFont(sc, x),
    'delete-font': (x, sc) => W.deleteFont(sc, x),
    'save-timer': (x, sc) => T.saveTimer(sc, x),
    'archive-timer': (x, sc) => T.archiveTimer(sc, x),
    ...extraActions(ctx),
  });
  const STAY = new Set(['preview-csv', 'import-csv', 'export-csv']); // these answer on the same page, with the result shown below the form
  const siteBack = (action, r) => {
    if (STAY.has(action)) return null;
    if (action === 'create-site') return link(ctx, '/crm/sites', { site: String(r.id) });
    if (action === 'archive-site') return link(ctx, '/crm/sites', { tab: b.kind ? `${b.kind}s` : 'funnels' });
    if (action === 'duplicate-site') return link(ctx, '/crm/sites', { site: String(r.id) });
    if (action === 'create-page' || action === 'import-page' || action === 'import-url') return link(ctx, '/crm/site-builder', { page: String(r.id) });
    if (action === 'share-link') return null;
    if (action === 'bulk-edit-products' && r && r.preview) return null; // W6.5: the preview stays on the page
    if (b.site_id && !['verify-domain', 'add-domain', 'assign-domain', 'remove-domain'].includes(action)) return link(ctx, '/crm/sites', { site: String(b.site_id), saved: action });
    if (b.back) return link(ctx, '/crm/sites', { tab: String(b.back) });
    return link(ctx, '/crm/sites', { tab: ['add-domain', 'verify-domain', 'domain-dns-auto', 'assign-domain', 'remove-domain'].includes(action) ? 'domains' : ['save-timer', 'archive-timer'].includes(action) ? 'timers' : ['save-section', 'delete-section'].includes(action) ? 'sections' : 'funnels' });
  };
  if (STAY.has(done.action) && b.site_id && !b.site) b.site = b.site_id;
  if (done.action === 'bulk-edit-products' && done.result && done.result.preview && b.site_id && !b.site) b.site = b.site_id; // W6.5: the preview renders on the store page
  finish(vm, done, siteBack);

  const tab = String(b.tab || 'funnels');
  const forms = await q('SELECT token, title, form_type FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY title LIMIT 200', [s.workspaceId, s.projectId]);
  vm.extra = { tab, base: '/crm/sites', pid: ctx.project.id, isAdmin: s.admin, forms, pageKinds, appUrl: String(config.appUrl || '').replace(/\/+$/, ''), flashShare: done.action === 'share-link' && done.result ? done.result : null };

  if (b.site) {
    const site = await S.getSite(s, b.site);
    vm.head = head(ctx, KIND_OF[`${site.kind}s`] ? `${site.kind}s` : 'funnels', site.name);
    const [tests, domains, audit, saved] = await Promise.all([
      Promise.all(site.pages.map(async (p) => ({ page_id: p.id, ...(await AB.getTest(s, p.id)), results: await AB.results(s, p.id) }))),
      D.listDomains(s), S.siteAudit(s, { limit: 60 }), S.listSaved(s),
    ]);
    vm.extra = { ...vm.extra, mode: 'site', site, tests, domains: domains.filter((d) => String(d.site_id) === String(site.id)), allDomains: domains, audit, saved, nav: navToText(site.settings.nav), fonts: Object.keys(FONTS), siteFonts: W.cleanFontList(site.settings.fonts), liveUrl: publicUrl(site), pageStats: await A.pageStats(s, { siteId: site.id, days: 30 }), templates: [], ...(await extraSiteData(site, s, b)) };
    if (done.action === 'bulk-edit-products' && done.result && done.result.preview) vm.extra.bulkPreview = done.result; // W6.5 D-A4-048
    if (done.action === 'preview-csv' && done.result) { vm.extra.csvPreview = done.result; vm.extra.csvText = String(b.csv || '').slice(0, 1000000); }
    if (done.action === 'export-csv' && done.result) vm.extra.csvExport = done.result.csv;
    if (done.action === 'import-csv' && done.result) vm.extra.csvImported = done.result;
    if (b.export) { try { vm.extra.exported = JSON.stringify(await S.exportPage(s, b.export), null, 2); } catch (e) { if (!e.crm) throw e; } }
    vm.kpis = [{ label: 'Pages', value: site.pages.length }, { label: 'Status', value: site.status === 'published' ? 'Published' : 'Draft' }, { label: 'Views (30 days)', value: vm.extra.pageStats.reduce((a, p) => a + p.views, 0) }, { label: 'Leads and orders (30 days)', value: vm.extra.pageStats.reduce((a, p) => a + p.leads + p.orders, 0) }];
    return vm;
  }

  vm.head = head(ctx, tab);
  vm.extra.mode = 'tab';
  if (KIND_OF[tab]) {
    const kind = KIND_OF[tab];
    const sites = await S.listSites(s, { kind });
    vm.extra = { ...vm.extra, kind, sites, templates: templatesFor(kind), archived: b.archived === '1' ? await S.listSites(s, { kind, archived: true }) : [] };
    vm.kpis = [{ label: tab[0].toUpperCase() + tab.slice(1), value: sites.length }, { label: 'Published', value: sites.filter((x) => x.status === 'published').length }, { label: 'Views (30 days)', value: sites.reduce((a, x) => a + x.views_30d, 0) }, { label: 'Leads and orders (30 days)', value: sites.reduce((a, x) => a + x.conversions_30d, 0) }];
    Object.assign(vm.extra, await extraTabData(tab, s, ctx));
  } else if (tab === 'analytics') {
    const sitesAll = await S.listSites(s, {});
    const data = await A.siteAnalytics(s, { range: b.range, site_id: b.site_filter || null, asset: b.asset, channel: b.channel, device: b.device, country: b.country });
    const pies = { Channels: pieSvg(data.shares.channels.slices, { label: 'Visits by channel' }), Browsers: pieSvg(data.shares.browsers.slices, { label: 'Visits by browser' }), Devices: pieSvg(data.shares.devices.slices, { label: 'Visits by device' }), Countries: pieSvg(data.shares.countries.slices, { label: 'Visits by country' }) };
    const blogData = await A.blogAnalytics(s, { range: b.range, site_id: b.site_filter || null });
    vm.extra = { ...vm.extra, sitesAll, data, pies, blogData, range: String(data.days), siteFilter: String(b.site_filter || '') };
    if (config.crm.siteGeoDrill) { // GHL parity lane D D-A5-056: states of a country on a map, and a state's cities
      vm.extra.geoDrill = await A.geoDrill(s, { siteId: b.site_filter || null, days: data.days, assetKind: b.asset || '', channel: b.channel || '', device: b.device || '' }, { country: b.geo_country || b.country || 'US', region: b.geo_region || '' });
      const keep = Object.fromEntries(['range', 'site_filter', 'asset', 'channel', 'device', 'country'].filter((k) => b[k]).map((k) => [k, String(b[k])]));
      vm.extra.geoHref = (region) => `/crm/sites?${new URLSearchParams({ project: String(ctx.project.id), tab: 'analytics', ...keep, geo_country: vm.extra.geoDrill.country, ...(region ? { geo_region: region } : {}) })}#geo-drill`;
    }
    vm.kpis = [{ label: 'Views', value: data.totals.views }, { label: 'Visitors', value: data.totals.visitors }, { label: 'Leads', value: data.totals.leads }, { label: 'Orders', value: data.totals.orders }, { label: 'Clicks', value: data.totals.clicks }];
  } else if (tab === 'domains') {
    vm.extra = { ...vm.extra, domains: await D.listDomains(s), sitesAll: await S.listSites(s, {}), hostTarget: D.appHost(), dnsAuto: !!config.crm?.dnsAutosetup };
  } else if (tab === 'timers') {
    vm.extra = { ...vm.extra, timers: await T.listTimers(s) };
  } else if (tab === 'embeds') {
    const o = cleanEmbedOptions(b); const pick = forms.find((f) => f.token === b.form_token);
    vm.extra = { ...vm.extra, ...(await extraTabData('embeds', s, ctx)), embed: { o, layouts: LAYOUTS, triggers: TRIGGERS, token: pick ? pick.token : '', snippet: pick ? embedSnippet(vm.extra.appUrl, pick.token, o) : '' } };
  } else if (tab === 'sections') {
    vm.extra = { ...vm.extra, saved: await S.listSaved(s) };
  } else if (tab === 'audit') {
    vm.extra = { ...vm.extra, audit: await S.siteAudit(s, { limit: 200 }) };
  } else if (Object.keys(await extraTabData(tab, s, ctx)).length) {
    vm.extra = { ...vm.extra, ...(await extraTabData(tab, s, ctx)) };
  } else { vm.extra.tab = 'funnels'; vm.extra.kind = 'funnel'; vm.extra.sites = await S.listSites(s, { kind: 'funnel' }); vm.extra.templates = templatesFor('funnel'); vm.extra.archived = []; }
  return vm;
}), { cost: 'local' });

// Settings arrive as flat form fields (the detail page). The nav is a text box; theme and SEO are small groups.
function siteSettingsFromForm(x, sc) {
  const metaTags = []; for (let i = 0; i < 6; i++) if (x[`meta_name_${i}`]) metaTags.push({ name: x[`meta_name_${i}`], content: x[`meta_content_${i}`] || '' });
  const out = {
    theme: { primary: x.theme_primary, bg: x.theme_bg, text: x.theme_text, font: x.theme_font, radius: x.theme_radius },
    nav: navFromText(x.nav_text), footer: x.footer, lang: x.lang, favicon: x.favicon, white_label: x.white_label === 'on' || x.white_label === '1',
    seo: { description: x.seo_description, og_image: x.seo_og_image, noindex: x.seo_noindex === 'on' || x.seo_noindex === '1', meta_tags: metaTags }, css: x.css,
  };
  const on = (v) => v === 'on' || v === '1';
  if (x.agent_documents_present === '1') out.agent_documents = on(x.agent_documents);
  if (x.biz_name !== undefined || x.biz_auto !== undefined) out.business = { auto: on(x.biz_auto), type: x.biz_type, name: x.biz_name, phone: x.biz_phone, email: x.biz_email, street: x.biz_street, city: x.biz_city, region: x.biz_region, postal: x.biz_postal, url: x.biz_url, logo: x.biz_logo, same_as: x.biz_same_as };
  if (x.ck_title !== undefined) {
    const cookies = []; for (let i = 0; i < 8; i++) if (x[`ck_name_${i}`]) cookies.push({ name: x[`ck_name_${i}`], purpose: x[`ck_purpose_${i}`], category: x[`ck_cat_${i}`], expires: x[`ck_exp_${i}`] });
    out.cookie = { enabled: on(x.ck_enabled), region: x.ck_region, position: x.ck_position, title: x.ck_title, body: x.ck_body, accept_label: x.ck_accept, reject_label: x.ck_reject, choices_label: x.ck_choices, policy_url: x.ck_policy, offer_analytics: on(x.ck_analytics), offer_marketing: on(x.ck_marketing), gate_code: on(x.ck_gate), code_category: x.ck_code_cat, cookies };
  }
  if (x.head_code !== undefined) out.head_code = x.head_code; // store.cleanSettings refuses a change from anyone but an owner or admin
  if (x.body_code !== undefined) out.body_code = x.body_code;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The page builder: one page (or one variation) as sections, columns and elements.
registerTool('crm/site-builder', guard(async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const b = req.query; const s = scopeOf(ctx);
  const vm = { state: 'ok', view: 'crm-site-builder', headStyle: 'crm', source: { name: 'RankHub (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const done = await perform(ctx, {
    'save-page': (x, sc) => (x.variant && x.variant !== 'A' ? AB.saveVariant(sc, { page_id: x.page_id, variant: x.variant, content: x.content }) : S.savePageContent(sc, { page_id: x.page_id, content: x.content, revision: x.revision })),
    'save-section': (x, sc) => S.saveSection(sc, x),
    'insert-saved': (x, sc) => S.insertSaved(sc, x),
    'autosave-page': (x, sc) => W.autosavePage(sc, x),
    'restore-version': (x, sc) => W.restoreVersion(sc, x),
    'save-element': (x, sc) => W.saveElement(sc, x),
    'insert-element': (x, sc) => W.insertSavedElement(sc, x),
    'delete-element': (x, sc) => W.deleteSavedElement(sc, x),
    'pageview-link': (x, sc) => W.pageviewLink(sc, x),
  });
  finish(vm, done, (action) => (action === 'pageview-link' || action === 'autosave-page' ? null : b.page_id ? link(ctx, '/crm/site-builder', { page: String(b.page_id), ...(b.variant && b.variant !== 'A' ? { variant: b.variant } : {}), saved: action }) : null));
  const pageId = b.page || b.page_id;
  if (!pageId) {
    const all = await S.listSites(s, {});
    const withPages = [];
    for (const st of all.slice(0, 30)) withPages.push({ id: st.id, name: st.name, kind: st.kind, pages: (await S.getSite(s, st.id)).pages });
    vm.head = { title: 'Page builder', tabs: [], actions: [] };
    vm.extra = { picker: withPages, pid: ctx.project.id };
    return vm;
  }
  const page = await S.getPage(s, pageId);
  const variant = ['B', 'C', 'D'].includes(String(b.variant || b.page_variant)) ? String(b.variant || b.page_variant) : 'A';
  let content = page.content;
  if (variant !== 'A') {
    const v = await q('SELECT content FROM site_page_variants WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [page.id, variant, s.workspaceId, s.projectId]);
    if (!v[0]) { vm.statusCode = 404; vm.flash = vm.error = 'That variation does not exist'; return vm; }
    content = parseContent(v[0].content);
  }
  const [timers, saved, widgets, forms] = await Promise.all([
    T.listTimers(s), S.listSaved(s),
    q('SELECT token, name FROM crm_chat_widgets WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 20', [s.workspaceId, s.projectId]),
    q('SELECT token, title FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY title LIMIT 200', [s.workspaceId, s.projectId]),
  ]);
  const refs = {
    form: forms.map((f) => ({ value: f.token, label: f.title })), timer: timers.map((t) => ({ value: String(t.id), label: t.name })),
    widget: widgets.map((w) => ({ value: w.token, label: w.name })), saved: saved.map((x) => ({ value: String(x.id), label: `${x.name} (${x.kind})` })),
    ...(await extraRefOptions(s)),
  };
  const [versions, savedElements] = await Promise.all([W.listVersions(s, page.id), W.listSavedElements(s)]);
  const pageElements = []; walkElements(content.sections || [], (e) => pageElements.push({ id: e.id, type: e.type, label: String(e.text || e.label || e.question || e.alt || e.url || '').slice(0, 40) }));
  const siblings = await q('SELECT id, title FROM site_pages WHERE workspace_id=? AND project_id=? AND site_id=? ORDER BY position, id', [s.workspaceId, s.projectId, page.site_id]);
  const test = await AB.getTest(s, page.id);
  vm.head = { title: page.title, tabs: [{ label: 'Back to site', href: link(ctx, '/crm/sites', { site: String(page.site_id) }), active: false }, ...siblings.map((p) => ({ label: p.title, href: link(ctx, '/crm/site-builder', { page: String(p.id) }), active: Number(p.id) === Number(page.id) }))], actions: [] };
  vm.extra = {
    page: { id: page.id, title: page.title, slug: page.slug, revision: page.revision, step_kind: page.step_kind }, site: { id: page.site.id, name: page.site.name, slug: page.site.slug, status: page.site.status, kind: page.site.kind },
    variant, test, content, headings: headingOutline(content), isAdmin: s.admin, pid: ctx.project.id,
    versions, savedElements, pageElements,
    schemaJson: jsonForScript({ elements: Object.fromEntries(Object.entries(ELEMENTS).map(([k, v]) => [k, { label: v.label, fields: v.fields }])), refs, common: COMMON_FIELDS }),
    contentJson: jsonForScript(content), previewUrl: `/crm/sites/preview/${page.id}?project=${ctx.project.id}${variant !== 'A' ? `&v=${variant}` : ''}`, saved,
  };
  return vm;
}), { cost: 'local' });

export { TEMPLATES };
