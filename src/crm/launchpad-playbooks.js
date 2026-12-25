// Per-trade Launchpad playbooks (GHL parity W7.3 D-A1-152, Batch S). A playbook is only an ORDER: the same real
// steps, sequenced the way that trade actually sets up (a roofer connects Google and reviews before products; a
// realty brand leads with calendars and forms). Static data on purpose — the steps themselves stay the live checks
// in crm-launchpad.js. Behind CRM_LAUNCHPAD_PLAYBOOKS; the trade comes from the project's settings.trade.
export const PLAYBOOKS = {
  roofing: { label: 'Roofing', order: ['google', 'gbp', 'reviews', 'contacts', 'opportunity', 'calendar', 'consent', 'workflow', 'audit', 'rank', 'form', 'product', 'business', 'link', 'snippet'] },
  'home-repairs': { label: 'Home repairs & remodeling', order: ['contacts', 'opportunity', 'calendar', 'reviews', 'consent', 'product', 'business', 'form', 'workflow', 'google', 'gbp', 'snippet', 'link', 'audit', 'rank'] },
  realty: { label: 'Real estate', order: ['contacts', 'calendar', 'form', 'opportunity', 'workflow', 'google', 'reviews', 'snippet', 'link', 'consent', 'product', 'business', 'audit', 'rank', 'gbp'] },
  facilities: { label: 'B2B facilities services', order: ['contacts', 'opportunity', 'product', 'business', 'workflow', 'calendar', 'consent', 'google', 'form', 'link', 'reviews', 'snippet', 'audit', 'rank', 'gbp'] },
};
export const playbookFor = (trade) => PLAYBOOKS[String(trade || '').toLowerCase()] || null;
// Sort a flat step list by the playbook order; steps the playbook does not name keep their place at the end.
export function orderSteps(steps, trade) {
  const pb = playbookFor(trade);
  if (!pb) return steps;
  const rank = new Map(pb.order.map((k, i) => [k, i]));
  return [...steps].sort((a, b) => (rank.get(a.key) ?? 999) - (rank.get(b.key) ?? 999));
}
