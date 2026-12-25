# Launch Descriptions — 10 / 50 / 200 Words (Drafts Only)

- **Date:** December 23, 2026 (copy rewritten December 24, 2026 — see Notes)
- **Work item:** W12.4 (Board #62)
- **Source of truth:** `src/marketing/descriptions.js` (`buildLaunchDescriptions(PRODUCT_NAME)`)
- **Status:** Drafts only — publishing to directories, stores, press, or launch posts is gated on Marcos's final approval.

---

## 10-word description (10 words)

> HarnessBiz turns your files into your own brain for business.

## 50-word description (50 words)

> HarnessBiz turns the estimates, checklists, manuals, and notes your business already runs on into a searchable brain you control. Jobs, CRM, scheduling, photos, and double-entry books live inside one unified workspace built for your whole team. Connect the AI you already trust over MCP, with scoped keys and human approvals.

## 200-word description (200 words)

> HarnessBiz turns your files into your own brain: the paid business app built by a working Kentucky contractor to run real field operations, not software demos. Instead of juggling separate apps for leads, estimates, scheduling, job photos, invoicing, and double-entry books, your entire team shares one workspace connected to a single source of truth. Drop in the price sheets, checklists, manuals, and notes your company already relies on, and HarnessBiz organizes them into a searchable brain, with Polymath and Zettle built directly inside the platform, never sold as add-ons. Your files live locally on your own device in open, portable Markdown (.md) format, so your knowledge stays yours and ready for full export whenever you choose. Connect Claude, ChatGPT, or any MCP-compatible AI you already pay for using scoped keys, with human approval gates holding external sends and sensitive changes, and zero AI credit meter from us. Get the app on the App Store, Google Play, or the hosted web — every screen — phone, desktop, and web — shows the same workspace and the same records. One flat price: $37 per month per workspace, no per-seat charges. Cancel any month and your workspace suspends safely without deleting your records.

---

### Notes
- Word counts are pinned automatically by `test/marketing.launch-assets.pure.test.js` using whitespace-token splitting.
- Zero `$` pricing appears in the 10-word or 50-word descriptions; the 200-word description states the single `$37` per-month, per-workspace price and the App Store / Google Play / hosted-web channels.
- Copy rewritten December 24, 2026 to the ratified closed launch model (Marcos, Dec 23, 2026): one paid $37 app, "Turn your files into your own brain", local-first Brain. The Dec 23 draft's open-source terms (AGPL free self-hosting, voluntary donation ask, web-only billing) are superseded — the open-source release is HELD and none of those terms may be published.
- Zero territory-cap copy (D3/T15) and zero claims that dark-flagged features or unshipped desktop installers are live.
