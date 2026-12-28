// G-04 (Dec 27, 2026): agent-directory listings — the packaging + metadata
// for RankHub's presence in the three AI agent directories:
//
//   - ChatGPT Apps (OpenAI Apps SDK, launched Oct 6, 2025 — an MCP server
//     plus reviewed listing metadata),
//   - the Claude Connectors directory (remote MCP server + listing),
//   - Microsoft Copilot (a Teams-format app package whose declarative agent
//     carries an API plugin over the same REST/OpenAPI surface).
//
// ONE canonical listing lives here; every directory's document is derived
// from it, so the three submissions can never drift apart. The submissions
// themselves are OPS, not code: each directory's developer account is
// private-only and the submit/review steps are the owner's (see
// docs/DIRECTORY-SUBMISSIONS.md and the gate pack's OWNER STEPS). Nothing
// in this module claims a listing exists — `submission.state` stays
// 'package-ready' until the owner submits, and the wording rule is pinned
// by test/agent-directory.pure.test.js.
//
// Pure module: origin in, documents out (the G-24 connect-ai pattern). The
// routes that serve these documents are flag-gated (AGENT_DIRECTORY,
// src/routes/agent-directory.js); the metadata itself is inert data.

const base = (origin) => String(origin || '').replace(/\/$/, '');

// The Copilot app package needs a GUID-shaped id. Partner Center issues the
// real one when the owner registers the app; until then the package carries
// this documented placeholder so the manifest validates structurally and the
// swap is a one-line change (DIRECTORY-SUBMISSIONS.md, Copilot section).
export const copilotAppIdPlaceholder = '00000000-0000-4000-8000-000000000004';

export const DIRECTORY_IDS = ['chatgpt', 'claude', 'copilot'];

const NAME = 'RankHub';
const TAGLINE = 'Turn your files into your own brain';
const SHORT_DESCRIPTION = 'The business harness for local service companies, run with your own AI.';
const LONG_DESCRIPTION = [
  'RankHub is the business harness for local service companies: one workspace for jobs, estimates and proposals,',
  'invoices and books, scheduling, reviews and follow-up — with your own AI connected over MCP doing the work',
  'under your rules. Connect RankHub to your AI assistant and it can read your board, check job status, run',
  'reports and draft the next step; writes and spends stay behind the same approval gates you use in the app,',
  'and every AI action is written to your activity log. Your files stay yours: RankHub turns the documents and',
  'SOPs you already have into the context your AI works from, instead of locking your business inside a chat.',
].join(' ');
const CAPABILITIES = [
  'Read the job board, pipeline and schedule for your workspace',
  'Check job, estimate and invoice status and report back with sources',
  'Run saved reports and SEO/visibility checks (spend is quoted before anything is bought)',
  'Draft follow-ups, estimates and review asks for your approval — sends and publishes never go out on an AI key alone',
  'Full activity log of every AI action, per key, revocable in one click',
];
const CATEGORIES = ['Business', 'Productivity'];

function listing(origin, directory, extra) {
  return {
    directory,
    displayName: NAME,
    tagline: TAGLINE,
    shortDescription: SHORT_DESCRIPTION,
    longDescription: LONG_DESCRIPTION,
    developerName: 'RankHub',
    categories: CATEGORIES,
    capabilities: CAPABILITIES,
    websiteUrl: `${origin}/verticalagent`,
    privacyPolicyUrl: `${origin}/privacy`,
    termsOfServiceUrl: `${origin}/terms`,
    supportUrl: `${origin}/support`,
    iconUrl: `${origin}/icon-512.png`,
    ...extra,
  };
}

// The MCP Server Card (SEP-1649 shape): the machine-readable description of
// the remote MCP server that the ChatGPT and Claude submissions point at,
// and that MCP clients are converging on for discovery.
function serverCard(origin) {
  return {
    serverInfo: { name: 'rankhub', version: '1.0.0', title: NAME, description: SHORT_DESCRIPTION, websiteUrl: `${origin}/verticalagent`, icons: [{ src: `${origin}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] }] },
    transport: { type: 'streamable-http', endpoint: `${origin}/mcp` },
    authentication: {
      required: true,
      schemes: [
        { type: 'oauth2', description: 'OAuth 2.1 with PKCE S256, dynamic client registration and per-client consent (MCP spec 2025-11-25 authorization floor). Scopes: read, run, write, publish.' },
        { type: 'apiKey', description: 'A scoped, revocable rh_ API key minted by the workspace owner in Settings > API & MCP.' },
      ],
      authorizationServerMetadata: `${origin}/.well-known/oauth-authorization-server`,
      protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
      openIdConfiguration: `${origin}/.well-known/openid-configuration`,
    },
    capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
    documentationUrl: `${origin}/connect-ai`,
  };
}

// Microsoft 365 Copilot reaches RankHub two ways in one package: the app
// manifest below (Teams format 1.17) and the API plugin document served at
// /copilot-plugin.json, whose runtime points at the live OpenAPI document —
// the same REST surface every other client uses.
function copilotManifest(origin) {
  const host = new URL(origin).host;
  return {
    $schema: 'https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json',
    manifestVersion: '1.17',
    version: '1.0.0',
    id: copilotAppIdPlaceholder,
    name: { short: NAME, full: 'RankHub — Business Harness' },
    developer: { name: 'RankHub', websiteUrl: `${origin}/verticalagent`, privacyUrl: `${origin}/privacy`, termsOfUseUrl: `${origin}/terms` },
    description: { short: SHORT_DESCRIPTION, full: LONG_DESCRIPTION },
    icons: { color: 'color.png', outline: 'outline.png' },
    accentColor: '#0B1F3A',
    validDomains: [host],
    copilotAgents: {
      declarativeAgents: [{
        id: 'rankhubAssistant',
        name: 'RankHub Assistant',
        description: LONG_DESCRIPTION,
        instructions: 'You help the owner run their business in RankHub. Read before you write: check the board, job status and reports first. Quote any spend before running it. Never send a customer-facing message or publish anything — draft it and let the owner approve. Report only what the API returned.',
        actions: [{ id: 'rankhubApi', type: 'APIPlugin', url: `${origin}/copilot-plugin.json` }],
      }],
    },
  };
}

function copilotPlugin(origin) {
  return {
    schema_version: 'v2',
    name_for_human: NAME,
    namespace: 'rankhub',
    description_for_human: SHORT_DESCRIPTION,
    description_for_model: 'RankHub business harness API: jobs, estimates, invoices, schedule, reports and the tool catalog for the connected workspace. Reads are free; calls that spend or write say so first and customer-facing sends stay draft-only for owner approval.',
    functions: [{
      name: 'runRankHubTool',
      description: 'Run one RankHub catalog tool by key (discover keys with GET /api/v1/catalog) and return its result with source and fetched_at.',
      parameters: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'Catalog tool key, e.g. crm/jobs.' },
          args: { type: 'object', description: 'Tool inputs as documented in the catalog.' },
        },
        required: ['tool'],
      },
      capabilities: { response_semantics: { data_path: '$', success_condition: 'Returns the tool result object.' } },
    }],
    runtimes: [{
      type: 'OpenApi',
      auth: { type: 'ApiKeyPluginVault', reference_id: 'rankhubApiKey' },
      spec: { url: `${origin}/api/v1/openapi.json` },
      run_for_functions: ['runRankHubTool'],
    }],
    contact_email: 'support@verticalagent.app',
  };
}

export function buildDirectoryPackage(origin) {
  const o = base(origin);
  const listings = {
    chatgpt: listing(o, 'chatgpt', {
      submission: {
        state: 'package-ready',
        program: 'ChatGPT Apps (Apps SDK) — app submission in the OpenAI developer console',
        ownerStep: 'Owner: sign in to the OpenAI developer console with the RankHub account, create the app pointing at the MCP endpoint below, paste the listing fields from this package, and submit for review. Private-only account; never shared.',
        reviewNotes: 'MCP server over Streamable HTTP at /mcp; OAuth 2.1 (PKCE S256 + dynamic registration) or a scoped owner-minted API key; every tool carries explicit readOnly/destructive/openWorld annotations; writes quote spend first and customer-facing sends stay draft-only behind owner approval.',
      },
    }),
    claude: listing(o, 'claude', {
      submission: {
        state: 'package-ready',
        program: 'Claude Connectors directory — remote MCP server submission',
        ownerStep: 'Owner: submit the remote MCP server (endpoint below) plus these listing fields through the Anthropic connector directory submission form on the RankHub account, and complete the review questionnaire. Private-only account; never shared.',
        reviewNotes: 'Remote MCP (Streamable HTTP) with the MCP 2025-11-25 authorization floor: RFC 9728 protected-resource metadata, OIDC discovery, RFC 7591 dynamic client registration, per-client consent screen, scoped/step-up tokens and a per-client audit log of agent writes.',
      },
    }),
    copilot: listing(o, 'copilot', {
      submission: {
        state: 'package-ready',
        program: 'Microsoft 365 Copilot — Partner Center app package (Teams manifest + API plugin)',
        ownerStep: 'Owner: register the app in Microsoft Partner Center on the RankHub account, replace the placeholder app id in the manifest with the issued GUID, zip the manifest with color.png (icon-512) and outline.png (icon-192), upload the package and submit for validation. Private-only account; never shared.',
        reviewNotes: 'Declarative agent over an API plugin whose runtime reads the live OpenAPI document at /api/v1/openapi.json; the user authenticates with their own scoped RankHub API key (plugin vault); no data leaves the workspace scope of that key.',
      },
    }),
  };
  return {
    name: NAME,
    generatedFor: o,
    mcp: { endpoint: `${o}/mcp`, transport: 'streamable-http' },
    listings,
    serverCard: serverCard(o),
    copilotManifest: copilotManifest(o),
    copilotPlugin: copilotPlugin(o),
  };
}

const GUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The review-readiness gate: returns a list of human-readable problems, []
// when the package is fit to submit. The route serves this beside the
// package so a stale or broken listing is visible, never silent.
export function validateDirectoryPackage(pkg, origin) {
  const o = base(origin);
  const problems = [];
  if (!pkg || typeof pkg !== 'object') return ['package is missing'];
  for (const id of DIRECTORY_IDS) {
    const l = pkg.listings?.[id];
    if (!l) { problems.push(`${id}: listing missing`); continue; }
    if (!l.displayName) problems.push(`${id}: display name missing`);
    if (!l.shortDescription || l.shortDescription.length > 80) problems.push(`${id}: short description missing or over 80 chars`);
    if (!l.longDescription || l.longDescription.length < 100) problems.push(`${id}: long description missing or under 100 chars`);
    if (!l.developerName) problems.push(`${id}: developer name missing`);
    if (!Array.isArray(l.categories) || !l.categories.length) problems.push(`${id}: categories missing`);
    if (l.privacyPolicyUrl !== `${o}/privacy`) problems.push(`${id}: privacy policy URL is not the live /privacy page`);
    if (l.termsOfServiceUrl !== `${o}/terms`) problems.push(`${id}: terms URL is not the live /terms page`);
    if (l.supportUrl !== `${o}/support`) problems.push(`${id}: support URL is not the live /support page`);
    if (!l.iconUrl?.startsWith(`${o}/`)) problems.push(`${id}: icon is not served from the app origin`);
    if (!Array.isArray(l.capabilities) || l.capabilities.length < 3) problems.push(`${id}: capability list too thin`);
    if (l.submission?.state !== 'package-ready') problems.push(`${id}: submission state must stay package-ready until the owner submits`);
    if (!l.submission?.ownerStep) problems.push(`${id}: owner step missing`);
  }
  const card = pkg.serverCard;
  if (!card) problems.push('server card missing');
  else {
    if (card.transport?.endpoint !== `${o}/mcp`) problems.push('server card: MCP endpoint is not this origin\'s /mcp');
    if (card.transport?.type !== 'streamable-http') problems.push('server card: transport is not streamable-http');
    const schemes = (card.authentication?.schemes || []).map((s) => s.type);
    if (!schemes.includes('oauth2')) problems.push('server card: oauth2 scheme missing');
    if (!schemes.includes('apiKey')) problems.push('server card: apiKey scheme missing');
  }
  const m = pkg.copilotManifest;
  if (!m) problems.push('copilot manifest missing');
  else {
    if (!GUID_RX.test(m.id || '')) problems.push('copilot: app id is not GUID-shaped');
    if (m.name?.short !== NAME) problems.push('copilot: short name drifted from the canonical listing');
    if (!m.validDomains?.includes(new URL(o).host)) problems.push('copilot: validDomains does not carry the app host');
    const action = m.copilotAgents?.declarativeAgents?.[0]?.actions?.[0];
    if (action?.url !== `${o}/copilot-plugin.json`) problems.push('copilot: API plugin action does not point at the served plugin document');
  }
  const pd = pkg.copilotPlugin;
  if (!pd) problems.push('copilot plugin missing');
  else if (pd.runtimes?.[0]?.spec?.url !== `${o}/api/v1/openapi.json`) problems.push('copilot plugin: runtime does not point at the live OpenAPI document');
  return problems;
}
