// W6.2 D-A6-038: a separate allow-list for gift cards. Pure: no database, no imports.
// A gift card code is stored value anyone holding it can spend, so these three keys are deny-by-default: only an owner or admin
// (and a role an owner gave the key to) may see the Gift cards tab and its codes, issue a card or void one. They are NOT part of
// the six pay.* area keys on purpose: holding pay.products does not open gift cards, and holding a gift key does not turn a role
// into a "granular" payments role that loses the parts it had.
export const GIFT_ACTIONS = ['view', 'issue', 'void'];
export const GIFT_PERMISSIONS = GIFT_ACTIONS.map((a) => `pay.giftcards.${a}`);
export const GIFT_LABELS = {
  'pay.giftcards.view': 'Gift cards: see the list, codes and balances',
  'pay.giftcards.issue': 'Gift cards: issue a card',
  'pay.giftcards.void': 'Gift cards: void a card',
};
// The gift card action each page button needs. redeem-gift-card by card number is a read of stored value, so it needs "view".
export const GIFT_ACTION_NEEDS = { 'issue-gift-card': 'issue', 'void-gift-card': 'void' };
// perms: a Set or array of the login's permission names ('admin' = an owner or admin session; an API key never holds it).
// Returns true or false; there is no legacy mode: a login without the key is refused.
export function giftDecision(perms, need) {
  const set = perms instanceof Set ? perms : new Set(perms || []);
  if (set.has('admin')) return true;
  if (need === 'view') return GIFT_PERMISSIONS.some((p) => set.has(p)); // issuing or voiding implies seeing the card
  return set.has(`pay.giftcards.${need}`);
}
