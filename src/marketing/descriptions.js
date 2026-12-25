// Launch descriptions (W12.4 / Board #62, Dec 23, 2026; copy rewritten
// Dec 24, 2026 [Claude] to the ratified closed launch model).
// Pure builder returning exact 10-, 50-, and 200-word descriptions parameterized
// by brand name (PRODUCT_NAME by default — HarnessBiz).
// Model: ONE paid app — $37/mo per workspace through the App Store, Google
// Play, and the hosted web; "Turn your files into your own brain"; the Brain
// lives locally on the user's device in open .md files; Polymath + Zettle
// built in. The Dec 22 open-source door (AGPL self-hosting + donation ask)
// is HELD and must not appear here — test/marketing.launch-assets.pure.test.js
// guards these strings. The 10- and 50-word descriptions stay price-free;
// only the 200-word states $37.
// Drafts only; publishing remains gated on owner sign-off.
import { PRODUCT_NAME } from './product.js';

export function buildLaunchDescriptions(brand = PRODUCT_NAME) {
  const name = String(brand || PRODUCT_NAME).trim() || PRODUCT_NAME;
  const short10 = `${name} turns your files into your own brain for business.`;
  const medium50 = `${name} turns the estimates, checklists, manuals, and notes your business already runs on into a searchable brain you control. Jobs, CRM, scheduling, photos, and double-entry books live inside one unified workspace built for your whole team. Connect the AI you already trust over MCP, with scoped keys and human approvals.`;
  const long200 = `${name} turns your files into your own brain: the paid business app built by a working Kentucky contractor to run real field operations, not software demos. Instead of juggling separate apps for leads, estimates, scheduling, job photos, invoicing, and double-entry books, your entire team shares one workspace connected to a single source of truth. Drop in the price sheets, checklists, manuals, and notes your company already relies on, and ${name} organizes them into a searchable brain, with Polymath and Zettle built directly inside the platform, never sold as add-ons. Your files live locally on your own device in open, portable Markdown (.md) format, so your knowledge stays yours and ready for full export whenever you choose. Connect Claude, ChatGPT, or any MCP-compatible AI you already pay for using scoped keys, with human approval gates holding external sends and sensitive changes, and zero AI credit meter from us. Get the app on the App Store, Google Play, or the hosted web — every screen — phone, desktop, and web — shows the same workspace and the same records. One flat price: $37 per month per workspace, no per-seat charges. Cancel any month and your workspace suspends safely without deleting your records.`;
  return { brand: name, short10, medium50, long200 };
}
