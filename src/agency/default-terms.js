/**
 * Built-in Terms of Service for the RankHub platform's own public site
 * (Dec 20, 2026). The /terms route serves a workspace-published revision
 * from agency_trust_revisions when one exists; until the platform publishes
 * its own revision, it falls back to this document so the page is never the
 * empty shell the Dec 20 site audit found ("No approved version has been
 * published on this domain"). A published revision always wins over this
 * default. Copy follows the Dec 23, 2026 app-only model (superseding the
 * Dec 22, 2026 open-source model and the Dec 16, 2026 rental model and its
 * Founding terms): the Service is a paid hosted app, $37/mo, bring your
 * own AI, no per-seat pricing, no AI credit meter, marketplace take 5%,
 * max 3 hosted businesses per trade per area.
 */

export const DEFAULT_TERMS_PUBLISHED_AT = new Date('2026-12-23T00:00:00Z');

export const DEFAULT_TERMS_BODY = `Terms of Service — HarnessBiz

Effective December 23, 2026. These terms govern use of the HarnessBiz business harness ("the Service"), operated by Vertical Agent. By using the Service you agree to these terms.

1. What the Service is
HarnessBiz is a business operating system for contractors and local service companies — jobs, customers, estimates, invoices, scheduling, books, phone, property management and growth tools in one workspace — provided as a harness for the artificial-intelligence agent you connect to it. You bring your own AI (for example Claude, ChatGPT, or any MCP-compatible agent). We provide the harness, the business records and the safety controls; your AI provider provides the intelligence, under your own account and subscription with that provider.

2. The hosted price
The Service is a hosted app, run for you on web, phone and desktop. The price is $37 per month per workspace, flat. There is no per-seat pricing and no AI credit meter: your team size and your AI's activity do not change the price. Hosted is billed monthly through Stripe. The first month is due before provisioning. Hosted continues month-to-month at the then-current public price and may be cancelled at any time, effective at the end of the paid period. There are no partial-month refunds except under section 4.

3. Territory (hosted only)
Hosted workspaces are capped at a maximum of 3 businesses per trade per area. Your trade and area are recorded in the territory ledger when your hosted plan starts. If your trade and area already hold three active hosted workspaces, a new hosted workspace cannot be provisioned and any application joins the waitlist in the order received. A territory position is held while your hosted plan is active and is released when it ends.

4. Hosted setup and refund
Hosted signups receive founder-guided setup of the workspace and a refund right — a full refund of the first month's hosted price if requested within 30 days of the customer's first review session. After that window, cancellation stops future billing and no partial-month refunds are given. There is no rate lock and no founding cohort: the hosted price is the public price, month-to-month.

5. Cancellation and your data
You may cancel at any time. Cancellation suspends the workspace; it does not delete it. Your business records remain stored and exportable, and a suspended workspace may be reactivated by resuming hosted billing. We do not sell your data, and we do not train models on your business records.

6. Your AI, your responsibility, our fence
Your AI acts through scoped API keys that you issue and may revoke at any time. Actions are tiered: your AI may draft freely; sending messages, moving money, sharing records and deleting data require human approval as configured in the workspace. Every AI action is written to an append-only, hash-chained work log. You are responsible for the instructions you give your AI and for reviewing its work; we are responsible for enforcing the scopes, tiers and log described here.

7. The marketplace
Workspace owners may list harnesses they build for sale or rent to other workspaces on the marketplace, at prices they set. The platform fee is 5% of each sale. Seller payouts are made through Stripe Connect and activate when Stripe Connect onboarding opens for the marketplace; until then no seller payout is promised or collected on a sale the payout rail cannot settle.

8. Platform Support Access
To operate, secure, and troubleshoot the service, authorized platform personnel may access a customer workspace through a controlled support session. Access is limited to the minimum necessary, is time-boxed, requires a recorded reason, and is logged in an append-only audit record the person accessing the workspace cannot alter. Read-only sessions cannot change customer data. Changes are made only with the customer's authorization, except in a documented break-glass situation (for example, an account that cannot be recovered any other way), which requires multi-factor re-authentication, expires automatically within 30 minutes, and is separately confirmed before any message is sent, payment is made, or data is deleted. Support sessions are visibly bannered while active, act under a support identity — never under the customer's own identity — and never expose customer passwords, API keys, or other secrets. Customers are notified of support access: entries appear in the workspace security/activity record, and break-glass entry and exit trigger an immediate email to the workspace owner. Platform personnel do not export customer data through support access. (This section matches section 5 of the Privacy Policy.)

9. Acceptable use
You agree not to use the Service to send unlawful or deceptive communications, to violate messaging-consent law (including the TCPA), to infringe the rights of others, or to attempt to access another workspace's data. We may suspend a workspace that does so, with notice where the situation allows.

10. Availability and liability
The Service is provided on an "as is" and "as available" basis. We work to keep it running and your data backed up, but we do not warrant uninterrupted operation. To the maximum extent permitted by law, our aggregate liability arising from the Service is limited to the amounts you paid us in the twelve months before the claim.

11. Changes to these terms
We may update these terms; material changes are announced on this page and, for active hosted customers, by email, at least 14 days before they take effect. Continued use after the effective date is acceptance.

12. Governing law
These terms are governed by the laws of the Commonwealth of Kentucky, United States.

Contact: support@verticalagent.app.`;
