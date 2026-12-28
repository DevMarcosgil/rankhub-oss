import crypto from 'node:crypto';
import { config } from './config.js';
import { q, one } from './db.js';
import { blockedWhileActing, blockedDuringSupport } from './acting-as.js'; // W1.6

export const SCOPES = ['read', 'run', 'write', 'publish'];
const ROLE_PERMISSIONS = {
  owner: ['read', 'run', 'write', 'publish', 'admin'],
  admin: ['read', 'run', 'write', 'publish', 'admin'],
  member: ['read', 'run', 'write'],
  viewer: ['read'],
};
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const SOCIAL_LIBRARY_ACTIONS = new Set(['hashtag-save', 'hashtag-delete', 'template-save', 'template-delete', 'view-save', 'view-delete', 'failed-copy']);
const FIELD_SHARE_ACTIONS = new Set(['send-proposal', 'send-change-order']); // BUG-009: see permissionFor
const PUBLIC = new Set(['/faq', '/changelog', '/es/faq', '/download', '/api/v1/openapi.json', '/api/v1/docs', '/api/v1/changelog', '/', '/login', '/signup', '/signup/complete' /* Paid signup landing (Dec 19, 2026): inert Stripe return page, src/routes/paid-signup.js */, '/forgot-password', '/reset-password', '/verify-email', '/accept-invite', '/healthz', '/status' /* 109: public status page */, '/jobs/tick', '/api/ghl/webhook', '/api/public/intake', '/robots.txt', '/sitemap.xml', '/privacy', '/support' /* ROS Apple layer: App Store legal/support pages (src/routes/ios-public.js), fetched without a session */, '/terms', '/dpa', '/verticalagent', '/trust' /* Pack D: public blueprint landing + trust status pages (src/launch/mount-pack-d.js) */, '/concierge', '/concierge/intake' /* TrnKey parity (2026-12-14): the public Concierge role-picker landing + intake form (src/routes/concierge.js); exact paths only — every signed-in /concierge/<slug> tool page stays behind auth */, '/connect-ai' /* G-24 (Dec 27, 2026): public "Connect your AI" page (src/routes/connect-ai.js) — pure render, key templates + MCP client configs, never a real key */, '/llms.txt', '/pricing', '/features/job-board', '/features/estimates-and-proposals', '/features/estimate-templates', '/features/instant-estimator', '/features/sketch-and-scan', '/features/crm', '/features/ai-harness', '/features/approval-gates', '/features/job-photos', '/features/call-tracking', '/features/invoices-and-books', '/features/scheduling', '/features/automations', '/features/spanish', '/for/roofers', '/for/property-managers', '/for/facilities', '/for/remodelers', '/how-it-works', '/territory', '/founding', '/self-hosted-vs-hosted', '/sell', '/for/roofing', '/founding/apply' /* Website Phase 1 decision core (Dec 20, 2026): rental-model pages from src/marketing/catalog.js + the Founding application POST (src/app.js) */, '/es/pricing', '/es/features/ai-harness', '/es/features/job-board', '/es/features/estimates-and-proposals', '/es/features/spanish' /* Ad-matched marketing landing pages (2026-12-15, src/routes/marketing-pages.js): pure public renders from src/marketing/catalog.js — exact paths only, no app surface shares these prefixes */]);
// 106: public inbound webhooks; the token is the credential, so no session and no CSRF (like /api/ghl/webhook).
// The exact PM bank adapter endpoint has a dedicated Ed25519 gate, is POST-only and disabled by default.
const isInboundHook = (path) => path === '/hooks/pm-bank' || path === '/api/stripe/webhook' || path === '/api/agents/market/webhooks/stripe' || /^\/hooks\/(?:in|social|pay|whatsapp|email|shopify|apps)\/[a-f0-9]{32}$/.test(path); // Harness Stage 8: /api/agents/market/webhooks/stripe — Stripe Connect events for the agent market (HARNESS_MARKET_TXN; signature-verified in market-txn.js, the signature is the auth, same posture as /api/stripe/webhook) // Batch R4: /hooks/apps/<token> app connector events (src/routes/hooks.js, CRM_APP_CONNECTORS) // W4.1: /hooks/shopify/<token> Shopify order webhook (src/routes/shopify-hooks.js, HMAC-signed) // W2.3: /hooks/email/<token> signed provider events (src/routes/email-w23.js) // 2026-10-31: /hooks/whatsapp/<token> Meta WhatsApp (src/routes/whatsapp-hooks.js) // wave 2: /hooks/social/<token> network webhooks (src/routes/social-hooks.js)
// Lane 16 (Phone System): carrier webhooks POST /hooks/phone/<32 hex number token>/<kind>. The credential is the carrier's request
// signature, checked in src/crm/phone/webhooks.js; there is no session and no CSRF cookie to ride on.
const isPhoneHook = (path) => /^\/hooks\/phone\/[a-f0-9]{32}\/(sms|voice|status|ivr|dial|voicemail|whisper|recording|bridge|drop|ai|client)$/.test(path);
// TrnKey parity (2026-12-14): the public Concierge intake POST carries no session and no CSRF cookie; the form's
// honeypot plus the workspace-must-carry-Concierge check in src/routes/concierge.js are its guards.
const isConciergeIntakePost = (req, path) => req.method === 'POST' && path === '/concierge/intake';
// RX-w7-03 (525): AI Receptionist carrier webhooks POST /hooks/voice/<32 hex settings token>/<kind>. Same rule as
// the phone hooks: the carrier's signature is the credential (src/routes/field-voice-hooks.js); no session, no CSRF.
const isVoiceHook = (path) => /^\/hooks\/voice\/[a-f0-9]{32}\/(voice|status|recording|transcription)$/.test(path);
// GHL parity lane 2: website chat widget. Exactly three public paths under /wc/<32 hex widget token>; the token is the key and the
// visitor secret travels in the POST body, so there is no session and no CSRF cookie to ride on (src/routes/chat-widget.js).
// GHL parity wave 2 lane 11: native sites. Everything under /site/ is public (src/routes/sites-public.js decides what exists); the
// visitor POSTs (beacon, partial lead, order, cart, webinar sign-up) carry no session, so they skip the CSRF cookie check; each has a
// honeypot or rate limit. The same POST endpoints also exist at the root for custom domains, where the Host header picks the site.
const SITE_POST = '_e|_partial|_order|_cart/add|_webinar/register|_webinar/beacon|_comment|_subscribe';
// W6.5 D-A4-040: the public review form joins the exempt list only with CRM_STORE_REVIEWS on (flag off: the POST gets the normal CSRF check).
const isSitePost = (path) => new RegExp(`^(/site/[a-z0-9-]{3,50})?/(${SITE_POST}${config.crm?.storeReviews === true ? '|_review' : ''})$`).test(path);
// W8.6 D-A5-103: the public event page and its sign-up form are allowed only when CRM_EVENTS=1. With the flag off these paths are
// exactly as on main: not public, and the sign-up POST gets the normal CSRF check.
const eventsOn = () => config.crm?.events === true;
const isEventPost = (path) => eventsOn() && /^\/ev\/[a-f0-9]{32}\/register$/.test(path); // the public sign-up form, no session and no CSRF cookie (the token is the key)
// GHL parity W5.6 (D-A1-056): the public share link /m/<32 hex> and its file and client-upload paths, only when CRM_MEDIA_LIBRARY=1.
// The token is the credential; the routes (src/routes/media-library.js) rate limit and answer a wrong or revoked token the same way.
const mediaOn = () => config.crm?.mediaLibrary === true;
const isMediaPost = (path) => mediaOn() && /^\/m\/[a-f0-9]{32}\/upload$/.test(path);
const isSitePublic = (path) => path.startsWith('/site/') || isSitePost(path) || isWbPublic(path);
// Website Builder WB-2 (WEBSITE_BUILDER): the published-site path /wb/<slug>
// is public exactly like /site/ — but only while the flag is on, and the
// store only ever serves the published (live) snapshot there. The anonymous
// lead POST skips the CSRF cookie check like the estimator/booking posts
// above: with no session there is nothing for a forged request to ride on;
// the honeypot on the form remains the spam guard.
const websitesOn = () => config.websites?.enabled === true;
const isWbPublic = (path) => websitesOn() && path.startsWith('/wb/');
const isWbLeadPost = (req, path) => req.method === 'POST' && !req.auth && websitesOn() && /^\/wb\/[a-z0-9-]{1,120}\/lead$/.test(path);
const isSiteFormPartial = (path) => /^\/site\/_partial\/form\/[a-f0-9]{64}$/.test(path);
const isChatWidget = (path) => /^\/wc\/[a-f0-9]{32}\/(widget\.js|messages|poll|event|file)$/.test(path);
// W9.3 GHL-750: the pool-number script and its visit POST for a website snippet (src/routes/phone-dni.js). Only with CRM_PHONE_DNI=1; the key is the credential.
const isDniPath = (path) => config.crm?.phoneDni === true && (/^\/dni\/[a-f0-9]{32}\.js$/.test(path) || /^\/dni\/[a-f0-9]{32}\/visit$/.test(path));
// The Instant Estimator form (lane 3) is posted by logged-out homeowners, often from an iframe on the owner's own website, where a
// SameSite cookie is not sent. With no session there is nothing for a forged request to ride on, so the CSRF cookie check is skipped
// for an anonymous POST to it only (the honeypot, per-address and per-link limits remain). A logged-in POST is still checked.
// W3.1 D-A2-033: a booking page inside an iframe on the owner's own site posts without our cookie (third-party cookies are blocked). With no session there is nothing for a
// forged request to ride on, so only an anonymous POST to the public booking address skips the CSRF cookie check; the honeypot, the per-address limit and the idempotency key remain.
const isAnonBookingPost = (req, path) => req.method === 'POST' && !req.auth && /^\/(b\/[a-f0-9]{32}|book\/[a-f0-9]{16}\/[a-z0-9-]{3,60})$/.test(path);
const isAnonEstimatorPost = (req, path) => req.method === 'POST' && !req.auth && /^\/estimate\/[^/]+(\/embed)?(\/choose|\/manual|\/structures|\/trace|\/map)?$/.test(path);
// The public lead form (/f/<64 hex token>, src/routes/crm.js) is embedded the same way: an <iframe> on the owner's own sites
// (?embed=1&site=<domain>). A cross-site frame sends no SameSite cookie, so an anonymous POST to it skips the CSRF cookie check exactly
// like the estimator above. Honeypot, per-address and per-form rate limits, the field allow-list and request_key idempotency remain;
// a logged-in POST is still checked.
// W5.2: /f/<token>/e takes anonymous page events (a random page id and what happened; no personal data) for the form's analytics.
// W5.1: the second shape, /f/<token>/save, stores a half-filled form for later (src/routes/crm.js); same honeypot and rate limits.
const isAnonFormPost = (req, path) => req.method === 'POST' && !req.auth && /^\/f\/[a-f0-9]{64}(\/save|\/e)?$/.test(path);
// Lane 15 (306): the OAuth endpoints an app's SERVER calls. They authenticate the client by id + secret in the request itself, never
// by a cookie, so there is no session to ride on and no CSRF token to send. (/oauth/authorize is NOT here: it needs a signed-in person.)
// Lane 15 (307): the external tracking script on a customer's own website. Exactly /x/t/<32 hex>.js (GET) and /x/t/<32 hex>/hit (POST,
// sent by a visitor's browser from another site, so no session and no CSRF cookie exist). The token is the key; src/routes/settings-extra.js
// rate-limits, checks the allowed sites and validates every field.
const isExtTracking = (path) => /^\/x\/t\/[a-f0-9]{32}(\.js|\/hit)$/.test(path);
const isOAuthMachinePath = (path) => path === '/oauth/token' || path === '/oauth/revoke' || path === '/oauth/register' || path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration' || path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp';
// Plan upload link (2026-11-01, plan-api-access): /api/v1/field/upload/<signed token>. The HMAC token in the path is the credential
// (src/field/plan-upload-link.js verifies it before any body is read), so there is no session, key or CSRF cookie to ride on.
export const PLAN_UPLOAD_RX = /^\/api\/v1\/field\/upload\/([A-Za-z0-9_-]{16,300}\.[A-Za-z0-9_-]{43})$/;
const isPlanUploadLink = (path) => PLAN_UPLOAD_RX.test(path);
// W2.1 D-A2-051: the signed upload link an API client PUTs a message attachment to (id.expiry.signature in the path is the credential, src/routes/conversation-files.js).
const isConvUploadLink = (path) => /^\/api\/v1\/conversations\/upload\/\d{1,15}\.\d{9,12}\.[A-Za-z0-9_-]{43}$/.test(path);
export function isPublicPath(path) {
  if (config.publicTrustCenter && (path === '/trust/terms' || path === '/trust/dpa')) return true;
  // Founding pre-sell page ($37 launch, Dec 22, 2026, Lane j): public ONLY while
  // FOUNDING_PRESALE=1 (src/routes/founding-presale.js). Flag off, these paths are
  // exactly as on main: not public, anonymous visitors get the login redirect.
  if (config.foundingPresale && (path === '/founding-presale' || path === '/founding-presale/checkout')) return true;
  // G-01 AI booking surface (src/api/ai-booking.js): public ONLY while AI_BOOKING=1;
  // the workspace booking key in the path is the credential, as on /book/<key>/<slug>.
  if (config.aiBooking && /^\/api\/ai-booking\/[a-f0-9]{16}\/(feed|availability|book|quote)$/.test(path)) return true;
  // G-04 agent-directory listings (src/routes/agent-directory.js): public
  // ONLY while AGENT_DIRECTORY=1. Flag off, these paths are exactly as on
  // main: not public, anonymous visitors get the login redirect (and the
  // routes themselves are never registered, so they 404 signed-in too).
  if (config.agentDirectory && (path === '/directories' || path === '/.well-known/agent-directory.json' || path === '/.well-known/mcp/server-card.json' || path === '/copilot-manifest.json' || path === '/copilot-plugin.json')) return true;
  // G-03 A2A card + status page (src/routes/a2a.js): public ONLY while
  // A2A=1. The POST /a2a delegation endpoint itself is NOT public — it is
  // authenticated (scoped key / OAuth token), like /mcp. Flag off, these
  // paths are exactly as on main: not public, anonymous visitors get the
  // login redirect (and the routes are never registered, so they 404
  // signed-in too).
  if (config.a2a && (path === '/.well-known/agent-card.json' || path === '/a2a-agent')) return true;
  return PUBLIC.has(path) || path === '/sso/start' || path === '/sso/google' || path === '/sso/callback' || path.startsWith('/static/') || path.startsWith('/auth/magic/') || path.startsWith('/reports/share/') || path.startsWith('/share/') || /^\/f\/[^/]+(\/embed\.js|\/save|\/e)?$/.test(path) || /^\/b\/[a-f0-9]{32}(\/manage\/\d+)?$/.test(path) || /^\/b\/o\/[a-f0-9]{32}$/.test(path) || /^\/b\/[a-f0-9]{32}\/embed\.js$/.test(path) || /^\/book\/[a-f0-9]{16}(\/[a-z0-9-]{3,60})?$/.test(path) /* W3.1: readable booking addresses and the embed loader */ || /^\/q\/[a-f0-9]{32}$/.test(path) || /^\/r\/[a-f0-9]{32}$/.test(path) /* wave 2 lane 18: public rental page */ || /^\/r\/[a-f0-9]{32}\/stay\/\d{1,15}$/.test(path) /* W3.2 D-A2-040: the guest's own cancel link (an HMAC in ?t= is the credential) */ || /^\/d\/[a-f0-9]{32}$/.test(path) || /^\/l\/[a-f0-9]{10}$/.test(path) || /^\/w\/[a-f0-9]{32}(\.json)?$/.test(path)
    // Field photos public pages (src/routes/field-photos.js; lane 5 builds the pages): share links, reports, showcase, widgets.
    || /^\/[gsr]\/[a-f0-9]{32}(\/(upload|comments|photos\/\d+\/thumb|thumb\/\d+))?$/.test(path) || /^\/g\/[a-f0-9]{32}\/download\/\d+$/.test(path) || /^\/g\/[a-f0-9]{32}\/photos\.zip$/.test(path) || /^\/r\/[a-f0-9]{32}\/report\.pdf$/.test(path) || /^\/showcase(\/\d+)?$/.test(path) || path === '/widgets/gallery.js' || path === '/widgets/map.js'
    || path === '/.well-known/apple-app-site-association' // 262: universal links (Apple fetches it without a session)
    || isPlanUploadLink(path) /* plan-api-access: the signed upload link */
    || /^\/cf\/\d{1,15}\.\d{9,12}\.[A-Za-z0-9_-]{43}$/.test(path) || isConvUploadLink(path) /* W2.1: signed file link for texts, signed upload link for API clients */
    || isOAuthMachinePath(path) || isExtTracking(path) || /^\/affiliate\/rha_\d{1,12}\.[A-Za-z0-9_-]{43}$/.test(path) // lane 15: OAuth token/revoke/metadata (client-authenticated) and the affiliate's own token page
    || /^\/devices\/open\/rhh_[A-Za-z0-9_-]{43}$/.test(path) // 262: one-time app handoff link
    || /^\/ct\/[a-f0-9]{32}(\/(file\/\d{1,15}|contract\.pdf|certificate\.pdf|decline))?$/.test(path) // W6.3 (W6.4 adds the decline answer): the signer's page for a contract sent by email, text or link (src/routes/contract-sign-w63.js)
    || /^\/dl\/[A-Za-z0-9_-]{16,300}\.[A-Za-z0-9_-]{43}$/.test(path) // RX-w2-44: expiring File Manager download link, src/field/document-link.js (HMAC + 10 minutes; checked in src/field/documents.js)
    || /^\/sign\/[A-Za-z0-9_-]{43}(\/file)?$/.test(path) // doc-signing (2026-10-04): public document signing link, src/field/doc-signing.js
    || /^\/o\/[a-f0-9]{32}\.gif$/.test(path) || /^\/u\/\d{1,15}\.[A-Za-z0-9_-]{22}$/.test(path) || /^\/resub\/\d{1,15}\.[A-Za-z0-9_-]{22}$/.test(path) /* W2.2 D-A2-042: the contact's own resubscribe link */ || /^\/prefs\/\d{1,15}\.[A-Za-z0-9_-]{22}$/.test(path) || /^\/vs\/[A-Za-z0-9_-]{20,64}$/.test(path) /* W2.3: topic preferences link, sender verification link */ // jn107: email open pixel (/o/<token>.gif) and one-click unsubscribe (/u/<id>.<sig>)
    || /^\/ics\/[a-f0-9]{32}\.ics$/.test(path) // 105: the ICS feed is token-authenticated (src/routes/ics.js checks the token)
    || /^\/p\/[a-f0-9]{32}(\/(sign|decline|proposal\.pdf|report\.pdf|change-order\/\d{1,4}|attachments\/\d{1,2}\.pdf|photo\/\d{1,2}))?$/.test(path) || /^\/c\/[a-f0-9]{32}(\/(sign|change-order\.pdf))?$/.test(path) // Roofr 098: customer proposal /p/<token> + change order /c/<token> pages, src/routes/proposals.js
    || (eventsOn() && /^\/ev\/[a-f0-9]{32}(\/register)?$/.test(path)) // W8.6 D-A5-103: public event page and free sign-up (src/routes/event-public.js; CRM_EVENTS only)
    || isInboundHook(path) // 106: POST /hooks/in/<token>
    || isPhoneHook(path) // lane 16: POST /hooks/phone/<token>/<kind>, signed by the carrier
    || isVoiceHook(path) // RX-w7-03: POST /hooks/voice/<token>/<kind>, signed by the carrier
    || /^\/pay\/[a-f0-9]{32}(\/(done|quote|review))?$/.test(path) || /^\/d\/[a-f0-9]{32}\/pay$/.test(path) // wave 2 lane 17: payment links, order forms, text to pay, pay an invoice (src/routes/pay-public.js)
    // ---- r12-photos-inbox ----
    || /^\/d\/[a-f0-9]{32}\/(files|img)\/\d{1,15}$/.test(path) // W6.1 GHL-142 / GHLD-15: an attachment or product picture of a document, checked against the link's own document (src/routes/documents.js)
    || /^\/d\/[a-f0-9]{32}\.pdf$/.test(path) // PR #119 residual: the public invoice/estimate PDF link opens logged out (src/routes/documents.js)
    || (config.crm?.estimateOptionalItems === true && /^\/d\/[a-f0-9]{32}\/options$/.test(path)) // lane A D-A1-148: the customer ticks optional items on a sent estimate (src/routes/documents.js; flag only)
    || /^\/estimate\/[^/]+(\/embed)?(\/choose|\/manual|\/pdf|\/aerial(\.jpg)?|\/address|\/structures|\/trace|\/map)?$/.test(path) || /^\/estimate\/[^/]+\/tiles\/\d+\/\d+\/\d+(\.jpg)?$/.test(path) || path === '/widgets/estimate.js' // Roofr parity lane 3 (258): the public Instant Estimator, src/routes/estimator.js
    || /^\/cd\/[a-f0-9]{32}\.(gif|json|js)$/.test(path) || /^\/a\/[a-z0-9]{12}$/.test(path) || /^\/affiliate\/[a-f0-9]{32}$/.test(path) // GHL lane 12: countdown timer image / JSON / script, affiliate link, affiliate portal (src/routes/lane12.js)
    || /^\/affiliate\/join\/[a-z0-9]{4,20}$/.test(path) || /^\/affiliate\/[a-f0-9]{32}\/tax-form$/.test(path) || /^\/affiliate\/script\/\d{1,15}\.js$/.test(path) || path === '/affiliate/lead' // Batch P (flag-gated in lane12.js): sub-affiliate sign-up, tax-form upload, outside-site script + lead endpoint. The staff tax-form DOWNLOAD (/affiliate/tax-form/<id>) is not here: it stays behind the session.
    // ---- r13-crm ----
    || /^\/k\/[a-f0-9]{32}\/\d{1,3}$/.test(path) // BQ-19 click redirect: only to a URL stored on that message (src/routes/r13-crm.js)
    || /^\/pros\/[^/]+\/?$/.test(path) // public business profile pages (src/routes/pros-public.js): an enabled profile only; the route itself 404s the rest
    || (config.seo?.field2029 === true && /^\/pros\/[^/]+\/(?:llms\.txt|agent\.json|proof\.json|evidence\.jsonld)$/.test(path)) // 2029 agentic discovery (SEO_FIELD_2029): opt-in per project; route 404s the rest
    || isSitePublic(path) // lane 11: native sites, src/routes/sites-public.js
    || (config.crm?.qrCardPage === true && /^\/card\/[a-f0-9]{32}(\/contact\.vcf)?$/.test(path)) // lane L D-A4-088: public business card page and its vCard (src/routes/card-page.js)
    || (mediaOn() && /^\/m\/[a-f0-9]{32}(\/(file\/\d{1,15}|upload))?$/.test(path)) // W5.6 D-A1-056: public share link, files and client upload (src/routes/media-library.js)
    || (config.crm?.fieldRequests === true && config.crm?.fieldRequestPage === true && /^\/jr\/[a-f0-9]{32}$/.test(path)) // lane B D-A2-048: the public job request page (src/routes/field-requests.js); the normal CSRF check applies to its POST
    || isChatWidget(path) || isDniPath(path); // BQ-20 / GHL-033: website chat /wc/<token>/(widget.js|messages|poll), src/routes/chat-widget.js
}
export function wantsJson(req) {
  return req.url.startsWith('/api/') || req.url.split('?')[0] === '/mcp' || req.url.split('?')[0] === '/a2a' || req.query?.format === 'json' || req.headers.accept?.includes('application/json') || !!req.headers.authorization;
}
export function safeRedirect(value, fallback = '/overview') {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\r\n\x00-\x20]/.test(value)) return fallback;
  try {
    const decoded = decodeURIComponent(value);
    // An encoded space (%20) in a query is legitimate (e.g. /seo/keyword-overview?keyword=roof%20repair);
    // only the decoded PATH must not turn into a protocol-relative or backslash URL, and no control chars anywhere.
    const decodedPath = decoded.split(/[?#]/)[0];
    if (decodedPath.startsWith('//') || /[\\\s]/.test(decodedPath) || /[\r\n\x00-\x1f]/.test(decoded)) return fallback;
    const parsed = new URL(value, 'https://rankhub.invalid');
    return parsed.origin === 'https://rankhub.invalid' ? value : fallback;
  } catch { return fallback; }
}
export function parseScopes(value) {
  if (value == null) return ['read']; // Legacy keys are strictly read-only.
  try {
    const list = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(list) ? list.filter(s => SCOPES.includes(s)) : [];
  } catch { return []; }
}
export function can(auth, permission) {
  if (!auth || !ROLE_PERMISSIONS[auth.user.role]?.includes(permission)) return false;
  return auth.kind !== 'api-key' || (permission !== 'admin' && Array.isArray(auth.scopes) && auth.scopes.includes(permission));
}
export function permissionFor(req) {
  const path = req.url.split('?')[0];
  const explicit = req.routeOptions?.config?.permission;
  if (explicit) return explicit;
  // API v1 + MCP: each request is classified here so a key's scopes apply. /mcp re-enters /api/v1 (and API
  // actions re-enter the form routes) with the same key, where the real operation is classified again.
  if (path === '/mcp') return 'read';
  // G-03: the A2A delegation endpoint classifies by JSON-RPC method — a
  // key needs the run scope to delegate or cancel work, read to poll it.
  if (path === '/a2a') return ['tasks/get', 'tasks/list'].includes(req.body?.method) ? 'read' : 'run';
  if (path.startsWith('/api/v1')) {
    if (path.startsWith('/api/v1/devices/')) return 'read'; // 262: any member registers their own phone
    if (SAFE.has(req.method)) return 'read';
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (path.startsWith('/api/v1/actions/')) return 'read';
    // CRM, field-job and property-management records are writes, whatever the route: a key needs the write scope to change
    // them (Property Management became its own toolkit, /api/v1/tools/pm/*, on 2026-10-12; the old field/<page> names match field).
    if (/^\/api\/v1\/tools\/(crm|field|pm)\//.test(path)) return b.run === true ? 'write' : 'read';
    // GHL parity W7.4 review: the Social Planner library buttons (hashtag groups, templates, saved searches, copy a failed post)
    // change stored rows, so a key needs the write scope for them, not just run. None of them schedules or posts.
    if (path === '/api/v1/tools/social/planner' && b.run === true && SOCIAL_LIBRARY_ACTIONS.has(String(b.action ?? b.params?.action ?? ''))) return 'write';
    // r13-seo review: a report cadence change emails the report outside RankHub on a schedule, so it is a publish
    // (role + key scope), never a plain run. The confirm tick is checked in runTool (src/api/tools.js).
    if (path === '/api/v1/tools/reports/schedules' && b.run === true && String(b.action ?? b.params?.action ?? '') === 'cadence') return 'publish';
    if (path.startsWith('/api/v1/tools/')) return b.run === true ? 'run' : 'read';
    // GHL-compatible CRM (src/api/ghl.js): searches are reads, everything else that changes data is a write.
    if (path.startsWith('/api/v1/ghl/')) return /^\/api\/v1\/ghl\/(contacts\/search|opportunities\/search|locations\/[^/]+\/tasks\/search|conversations\/messages)$/.test(path) ? 'read' : 'write';
    if (path.startsWith('/api/v1/catalog/')) return b.run === true && b.dry_run !== true ? 'run' : 'read';
    if (path === '/api/v1/jobs' || /^\/api\/v1\/reports\/[^/]+\/run$/.test(path)) return 'run';
    return 'write';
  }
  if (path === '/settings/apps' && SAFE.has(req.method)) return 'read'; // program P1: any member may read which apps are on; the POST stays admin
  if (/^\/(settings|connect|billing)(\/|$)/.test(path)) return 'admin';
  if (SAFE.has(req.method)) return 'read';
  if (path === '/logout' || path === '/projects/select' || path.startsWith('/account/')) return 'read';
  if (path === '/x/social/posts') return req.body?.scheduled_at ? 'publish' : 'write';
  if (path === '/x/pr/alerts' || /\/(publish|send|schedule|schedules|cadence)(\/|$)/.test(path)) return 'publish'; // cadence: /x/reports/:id/cadence emails the report (r13-seo review)
  const action = String(req.body?.action || req.query?.action || '');
  // BUG-009 (2026-10-05): "Ready to share" on a proposal or change order only freezes it and makes the customer link
  // (nothing is emailed or texted), so it is a write, not a publish. The Jobs lane's own gate still applies on top
  // (money.edit, src/tools/field-roofr.js), so a Sales/Office role with money.edit can send and Crew cannot.
  if (FIELD_SHARE_ACTIONS.has(action) && /^\/field\/proposals?$/.test(path)) return 'write';
  // Field quick wins (2026-10-07, B): "schedule-job" on the Job page books a CRM appointment for our own crew and sends
  // nothing to the customer, so it is a write, not a publish. jobs.edit is checked on top (src/tools/field-schedule.js).
  if (action === 'schedule-job' && path === '/field/job') return 'write';
  if (/publish|send|schedule/.test(action)) return 'publish';
  if (/save|delete|remove|create|add|restore|undo|whitelist|disavow|setup|import|update/.test(action) || req.body?.wa_action === 'save' || req.body?.save === '1') return 'write';
  if (['run-local', 'run_grid', 'rival_reviews', 'angles', 'titles', 'headlines'].includes(action) || req.body?.run === '1' || req.query?.run === '1' || /\/(run|check|snapshot|compare|brand-bio|pitch|topic-search|suggest-list)$/.test(path)) return 'run';
  return 'write';
}
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function csrfSignature(nonce, session) {
  return crypto.createHmac('sha256', config.sessionSecret || 'dev-secret-not-for-production').update(`${nonce}|${session || 'anonymous'}`).digest('base64url');
}
export function csrfToken(session) {
  const nonce = crypto.randomBytes(24).toString('base64url');
  return `${nonce}.${csrfSignature(nonce, session)}`;
}
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
export function validCsrf(token, session) {
  if (typeof token !== 'string' || token.length > 160) return false;
  const parts = token.split('.');
  const [nonce, sig] = parts;
  return parts.length === 2 && /^[A-Za-z0-9_-]{32}$/.test(nonce || '') && equal(sig, csrfSignature(nonce, session));
}
export async function consumeRateLimit(key, { limit, seconds }) {
  const bucket = Math.floor(Date.now() / (seconds * 1000));
  const hash = digest(`${key}:${bucket}`);
  await q('INSERT INTO security_rate_limits (bucket_hash, hits, expires_at) VALUES (?, 1, DATE_ADD(NOW(), INTERVAL ? SECOND)) ON DUPLICATE KEY UPDATE hits = hits + 1', [hash, seconds]);
  const row = await one('SELECT hits FROM security_rate_limits WHERE bucket_hash = ?', [hash]);
  // Bounded cleanup also works without a separate scheduler.
  await q('DELETE FROM security_rate_limits WHERE expires_at < NOW() LIMIT 100');
  return Number(row.hits) <= limit;
}

export function installSecurity(app) {
  app.decorateRequest('csrfToken', '');
  app.addHook('preHandler', async (req, reply) => {
    const path = req.url.split('?')[0];
    const cookie = req.cookies?.rh_csrf;
    const session = req.cookies?.rh_session;
    req.csrfToken = validCsrf(cookie, session) ? cookie : csrfToken(session);
    if (cookie !== req.csrfToken && !isSitePost(path)) reply.setCookie('rh_csrf', req.csrfToken, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProd(), maxAge: 86400 });
    // same-origin, not no-referrer: with no-referrer Chrome sends `Origin: null` on our own form POSTs and the
    // origin check below refused every browser form. Cross-origin links still get no referrer.
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (config.isProd()) reply.header('Strict-Transport-Security', 'max-age=31536000');
    if (!path.startsWith('/static/')) reply.header('Cache-Control', 'no-store');
    if (!isPublicPath(path) && !req.auth) {
      // G-02 / RFC 9728 §5.1: an unauthenticated /mcp call gets the Protected Resource
      // Metadata challenge here (this gate answers before the MCP route ever runs), so a
      // remote MCP client can discover the authorization server from the 401 alone.
      if (path === '/mcp') reply.header('WWW-Authenticate', `Bearer resource_metadata="${config.appUrl}/.well-known/oauth-protected-resource/mcp", scope="read run write publish"`);
      if (wantsJson(req)) return reply.code(401).send({ error: 'authentication_required' });
      return reply.redirect(`/login?next=${encodeURIComponent(safeRedirect(req.url))}`);
    }
    if (req.auth && req.auth.workspace.plan !== 'internal' && (/^\/assets(\/|$)/.test(path) || path === '/reports/discoveries' || path.startsWith('/reports/discoveries/') || /^\/apps\/(agents|playbook)$/.test(path) || path === '/api/playbook' || /^\/x\/(assets|discoveries)(\/|$)/.test(path))) return reply.code(403).send({ error: 'internal_workspace_only' });
    if (req.auth && !isPublicPath(path) && !can(req.auth, permissionFor(req))) return reply.code(403).send({ error: 'permission_denied' });
    // W1.6 D-A1-127: while acting as another user nothing may change how a login signs in, who owns the workspace, or mint a credential
    // that would outlive the act-as session; every other change is written to the audit log under the real person's id.
    if (req.auth?.impersonator && !SAFE.has(req.method)) {
      if (blockedWhileActing(req.method, path, req.routeOptions?.url)) return reply.code(403).send({ error: 'not_while_acting_as', message: 'Stop acting as this user first: passwords, members, keys, ownership and sign-in settings cannot be changed while you are acting as someone else.' });
      if (path !== '/acting-as/stop') await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)", [req.auth.workspace.id, req.auth.impersonator.id, 'security.acting_as.write', req.auth.impersonator.sid, `${req.method} ${path} as user ${req.auth.user.id}`.slice(0, 500)]).catch(() => {});
    }
    if (req.auth?.support && blockedDuringSupport(req.method, path, req.routeOptions?.url)) return reply.code(403).send({ error: 'not_during_support', message: 'Support access cannot add people, keys or devices, or export or delete company data.' });
    const schedulesChecks = (/\/(schedule|schedules)(\/|$)/.test(path) && !path.startsWith('/x/social/')) || path === '/x/traffic/watch';
    if (req.auth && !SAFE.has(req.method) && (req.body?.run === '1' || req.query?.run === '1' || schedulesChecks) && !can(req.auth, 'run')) return reply.code(403).send({ error: 'run_permission_required' });
    if ((req.auth?.kind === 'api-key' || req.auth?.kind === 'device') && (/^\/account(\/|$)/.test(path) || path === '/logout')) return reply.code(403).send({ error: 'browser_session_required' });
    // Webhook authentication is verified by the webhook handler; no browser cookies authorize it.
    // /api/public/intake is signed with a per-site HMAC. A browser cookie does not authorize it.
    if (!SAFE.has(req.method) && path !== '/api/ghl/webhook' && path !== '/api/public/intake' && !isInboundHook(path) && !isPhoneHook(path) && !isVoiceHook(path) && !isChatWidget(path) && !isDniPath(path) && !isSitePost(path) && !isEventPost(path) && !isMediaPost(path) && !isSiteFormPartial(path) && !(isOAuthMachinePath(path) && path !== '/.well-known/oauth-authorization-server') && !isPlanUploadLink(path) && !isConvUploadLink(path) && !(isExtTracking(path) && path.endsWith('/hit')) && req.auth?.kind !== 'api-key' && req.auth?.kind !== 'device' && !req.auth?.internal && !isAnonEstimatorPost(req, path) && !isAnonBookingPost(req, path) && !isWbLeadPost(req, path) && !isAnonFormPost(req, path) && !isConciergeIntakePost(req, path)) {
      const supplied = req.headers['x-csrf-token'] || req.body?._csrf;
      if (!equal(supplied, cookie) || !validCsrf(cookie, session)) return reply.code(403).send({ error: 'csrf_invalid', message: 'Reload this page and submit the form again.' });
      // `Origin: null` (privacy settings, no-referrer pages) carries no cross-site signal; the CSRF token above
      // already proved the form came from our page, so only a real, different origin is refused.
      // The app is served from more than one of the owner's own domains (verticalagent.app and
      // acmeroofing.example) while APP_URL names just one: an Origin that matches the host this very
      // request was sent to is same-origin by definition, so it is accepted alongside APP_URL. Before this,
      // every browser POST made on the other domain failed 403 origin_invalid and the job dialog's
      // Move to trash / Archive submits died silently (raw JSON in the frame, job unchanged).
      if (req.headers.origin && req.headers.origin !== 'null') {
        try {
          const origin = new URL(req.headers.origin);
          // URL.host drops a default port (:80/:443); the Host header may keep it. Compare both ways.
          const hostHeader = String(req.headers.host || '').toLowerCase();
          const sameHost = origin.host.toLowerCase() === hostHeader || origin.host.toLowerCase() === hostHeader.replace(/:(80|443)$/, '');
          if (origin.origin !== new URL(config.appUrl).origin && !sameHost) return reply.code(403).send({ error: 'origin_invalid' });
        }
        catch { return reply.code(403).send({ error: 'origin_invalid' }); }
      }
    }
    if (req.auth && !isPublicPath(path) && config.isProd() && !req.auth.user.email_verified_at && permissionFor(req) !== 'read' && !['/projects/new', '/onboarding/projects'].includes(path)) return reply.code(403).send({ error: 'email_verification_required', message: 'Verify your email from the Account page first.' });
    if (['/login', '/signup', '/forgot-password', '/reset-password', '/verify-email', '/accept-invite', '/account/verification', '/account/password'].includes(path) && req.method === 'POST') {
      const allowed = await consumeRateLimit(`auth:${path}:${req.ip}`, { limit: path === '/login' ? 20 : 8, seconds: 900 });
      const email = String(req.body?.email || '').trim().toLowerCase();
      const accountAllowed = !email || await consumeRateLimit(`email:${path}:${email}`, { limit: path === '/login' ? 15 : 5, seconds: 900 });
      if (!allowed || !accountAllowed) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    }
    if (req.auth && permissionFor(req) !== 'read') {
      // photo-inbox (2026-10-23): a bulk photo upload sends one request per photo, so photo uploads count in their own
      // bucket (600 a minute) and a 1,000-photo upload never uses up the 120 writes a minute the rest of the workspace shares.
      const photoUpload = path === '/api/v1/field/photos/upload';
      const allowed = await consumeRateLimit(photoUpload ? `photo-upload:${req.auth.workspace.id}` : `workspace:${req.auth.workspace.id}`, { limit: photoUpload ? 600 : 120, seconds: 60 });
      if (!allowed) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
  });
  app.addHook('onSend', async (req, reply, payload) => {
    const location = reply.getHeader('location');
    if (typeof location === 'string' && /^[\/\\]/.test(location)) reply.header('Location', safeRedirect(location));
    if (typeof payload !== 'string' || !String(reply.getHeader('content-type') || '').includes('text/html')) return payload;
    const hidden = `<input type="hidden" name="_csrf" value="${req.csrfToken}">`;
    // A single server-side pass keeps every existing native form (including HTMX partials) protected.
    return payload.replace('</head>', `<meta name="csrf-token" content="${req.csrfToken}"></head>`).replace(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi, (whole, attrs, body) => {
      if (/name=["']run["'][^>]*value=["']1["']/.test(body)) attrs = /\bmethod\s*=/.test(attrs) ? attrs.replace(/\bmethod\s*=\s*(["'])get\1/i, 'method="post"') : `${attrs} method="post"`;
      // A form that already carries its own _csrf field (e.g. the PR #780 pt-keyword-actions partial,
      // rendered with the real per-request token) keeps exactly that one: a second injected field
      // would parse to an array and the CSRF check would refuse the submit.
      return `<form${attrs}>${/\bmethod\s*=\s*["']post["']/i.test(attrs) && !/name=["']_csrf["']/.test(body) ? hidden : ''}${body}</form>`;
    });
  });
}
