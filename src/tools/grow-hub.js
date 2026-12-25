// src/tools/grow-hub.js — Grow Hub (/grow/hub): the Classic directory for the ROS Grow
// hub (/ros/grow). The ROS hub groups its workflows in three sections (strategy-navigation.js
// growSections); this page mirrors those sections with links to the Classic twins built by
// the Grow parity lane (src/tools/grow-*.js), plus the two Grow items that already had
// Classic homes (Real Estate Sales -> the FlexMLS pages, Local rankings -> /local/map-rank).
// Links are computed from the live ia registry, so a flag-off surface never gets a link.
import { registerTool } from './registry.js';
import { findToolkit, findTool } from '../ia.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. Grow pages run on the selected project.', source: src() });

/** One hub card: a grow tool slug when registered, else a fixed Classic path. */
function card(toolkitKey, slug, path, note) {
  if (slug && !findTool(toolkitKey, slug)) return null;
  return { href: path, title: slug ? findTool(toolkitKey, slug).tool.title : null, note: note || (slug ? findTool(toolkitKey, slug).tool.blurb : '') };
}

registerTool('grow/hub', async (ctx) => {
  if (!ctx.project) return noProject();
  const pid = ctx.project.id;
  const q = `?project=${pid}`;
  const g = (slug, note) => card('grow', slug, `/grow/${slug}${q}`, note);
  const sections = [
    {
      title: 'Business setup',
      cards: [
        g('launch'), g('journey'), g('licenses'),
      ].filter(Boolean),
    },
    {
      title: 'Search and leads',
      cards: [
        g('report'), g('website-health'), g('market'), g('market-review'), g('territories'), g('benchmark'), g('companies'),
        ...(findTool('realty', 'search') ? [{ href: `/realty/search${q}`, title: 'Real Estate Sales', note: 'The MLS, live: search FlexMLS in plain English, work a listing, read the market, run a CMA.' }] : []),
        { href: `/local/map-rank${q}`, title: 'Local Rankings', note: 'The grid rank tracker — the Territory Board companion tool.' },
      ].filter(Boolean),
    },
    {
      title: 'Team and finances',
      cards: [
        g('strategy'), g('campaigns'), g('resources'), g('fleet'), g('fence'), g('stock'), g('scorecard'), g('production'), g('hiring'), g('board'), g('learn'),
      ].filter(Boolean),
    },
  ];
  const toolkit = findToolkit('grow');
  return {
    state: 'ok',
    view: 'grow-hub',
    source: src(),
    extra: { sections, toolkitTitle: toolkit?.title || 'Grow' },
  };
});
