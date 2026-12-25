// THE one place the launched product's name lives (Dec 22, 2026, $37 launch — Lane j).
//
// The harness is relaunched under the name HarnessBiz — chosen by the owner
// Dec 23, 2026 ("a name that is about the business as a harness"). Every
// customer-facing launch surface (today: the Founding pre-sell page,
// src/marketing/founding-presale.js) takes the product name from PRODUCT_NAME
// below and nowhere else: set PRODUCT_NAME in the environment to override,
// otherwise the HarnessBiz default applies.
//
// Do NOT hard-code a product name in launch copy. RankHub remains the
// internal/working system name (config.appName, Marcos's own ops) — it is
// deliberately NOT renamed by the launch sweep.
export const PRODUCT_NAME = String(process.env.PRODUCT_NAME || '').trim() || 'HarnessBiz';
