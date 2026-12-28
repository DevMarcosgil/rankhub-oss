// G-03 (Dec 28, 2026): A2A agent card + delegation surface — RankHub as a
// peer in the Agent2Agent protocol (Google, announced Apr 9, 2025; moved
// to the Linux Foundation Jun 23, 2025).
//
// Two halves, one module of truth for the shapes:
//   1. The Agent Card (buildAgentCard): the machine-readable description a
//      peer agent reads at /.well-known/agent-card.json before delegating
//      — who RankHub is, where its JSON-RPC endpoint lives, how to
//      authenticate (the G-02 OAuth 2.1 floor or a scoped rh_ key — the
//      same credentials as /mcp, no new auth system), and the skills it
//      accepts delegation for: estimate, dispatch, follow-up (the gap
//      entry's named three).
//   2. The Task mapping (a2aTaskFromRow): a delegated task accepted at
//      POST /a2a is stored in a2a_tasks (migration 956) and read back in
//      the A2A Task shape. Acceptance is honest about what it is: the task
//      lands in the workspace's delegation queue in state `submitted`;
//      the workspace's own AI works it under the existing harness
//      delegation gates (harness/delegate) and the owner approves sends —
//      an A2A task never executes business work, sends, or spends by
//      itself. The card's capabilities say the same: streaming and push
//      notifications are false because the endpoint does not do them.
//
// Pure module: origin/rows in, documents out (the G-04 agent-directory
// pattern). The serving layer is src/routes/a2a.js, flag-gated (A2A,
// FEATURES_OPT_IN carry only). The per-project buyer-agent card at
// /pros/<domain>/agent.json (SEO_FIELD_2029, src/seo/field-evidence-math.js)
// is a different surface — a single business's proof card — and is not
// touched or duplicated here: this card describes the RankHub agent
// itself, platform-wide.

const base = (origin) => String(origin || '').replace(/\/$/, '');

export const A2A_PROTOCOL_VERSION = '0.3.0';

export const A2A_SKILL_IDS = ['estimate', 'dispatch', 'follow-up'];

// The A2A TaskState vocabulary (spec §Task). Stored states use exactly
// these spellings; anything unrecognized surfaces as 'unknown'.
export const A2A_TASK_STATES = [
  'submitted', 'working', 'input-required', 'completed', 'canceled',
  'failed', 'rejected', 'auth-required', 'unknown',
];
export const A2A_TERMINAL_STATES = ['completed', 'canceled', 'failed', 'rejected'];

const SKILLS = [
  {
    id: 'estimate',
    name: 'Draft an estimate',
    description: 'Delegate a request to draft an estimate or proposal for a job in the workspace: the request, the address and whatever measurements or notes the delegating agent already has are accepted as the task brief. The result is a draft for the owner to price and approve — an A2A task never sends a priced document to a customer.',
    tags: ['estimate', 'proposal', 'pricing', 'roofing', 'field-service'],
    examples: [
      'Draft an estimate for the roof replacement at 12 Main St — 28 squares, tear-off, architectural shingles.',
      'Prepare a proposal draft for the gutter job we discussed yesterday.',
    ],
  },
  {
    id: 'dispatch',
    name: 'Request dispatch or scheduling',
    description: 'Delegate a request to schedule or dispatch work: a visit, an inspection or a crew assignment for a job in the workspace. The task is accepted with the requested window and job reference; the actual booking is made by the workspace under its own calendar and capacity rules, and the customer is never contacted by the delegating agent.',
    tags: ['dispatch', 'scheduling', 'calendar', 'crew', 'field-service'],
    examples: [
      'Schedule a roof inspection for 12 Main St this week and report the booked window.',
      'Dispatch the repair crew to the leak call at 40 Oak Ave tomorrow morning.',
    ],
  },
  {
    id: 'follow-up',
    name: 'Request customer follow-up',
    description: 'Delegate a follow-up on an existing job, estimate or invoice in the workspace: check the status, and draft the follow-up message for the owner to approve. Sends stay behind the workspace approval gates — a delegated follow-up produces a draft and a status report, never an unapproved customer message.',
    tags: ['follow-up', 'status', 'crm', 'draft', 'customer'],
    examples: [
      'Follow up on the estimate sent to the Millers last week and draft the nudge.',
      'Check the status of invoice 1042 and draft a payment reminder for approval.',
    ],
  },
];

export function buildAgentCard(origin) {
  const o = base(origin);
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: 'RankHub',
    description: 'RankHub is the business harness for local service companies: jobs, estimates and proposals, scheduling and dispatch, invoices and books — run with the owner\'s own AI under the owner\'s rules. Peer agents delegate bounded tasks (estimate, dispatch, follow-up) to a workspace here over A2A; every task is accepted into that workspace\'s delegation queue, worked by the workspace\'s own AI under its approval gates, and reported back in the A2A Task shape. Customer-facing sends and spends are never executed by a delegated task alone.',
    url: `${o}/a2a`,
    preferredTransport: 'JSONRPC',
    additionalInterfaces: [{ url: `${o}/a2a`, transport: 'JSONRPC' }],
    provider: { organization: 'RankHub', url: `${o}/verticalagent` },
    version: '1.0.0',
    documentationUrl: `${o}/connect-ai`,
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
    securitySchemes: {
      bearer: {
        type: 'http', scheme: 'bearer', bearerFormat: 'RankHub API key (rh_)',
        description: 'A scoped, revocable rh_ API key minted by the workspace owner in Settings > API & MCP. The key\'s workspace and project scopes bound every delegated task; sends and publishes stay behind owner approval.',
      },
      oauth2: {
        type: 'oauth2',
        description: 'OAuth 2.1 with PKCE S256, dynamic client registration and per-client consent (the G-02 MCP authorization floor, shared with /mcp).',
        flows: {
          authorizationCode: {
            authorizationUrl: `${o}/oauth/authorize`,
            tokenUrl: `${o}/oauth/token`,
            scopes: {
              read: 'Read the workspace board, jobs and task states',
              run: 'Run tools and accept delegated tasks (message/send, tasks/cancel)',
              write: 'Create and update records the delegated task needs',
            },
          },
        },
      },
    },
    security: [{ bearer: [] }, { oauth2: ['read', 'run', 'write'] }],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: SKILLS.map((s) => ({ ...s, inputModes: ['text/plain', 'application/json'], outputModes: ['text/plain', 'application/json'] })),
    supportsAuthenticatedExtendedCard: false,
  };
}

// The card's own review gate: returns human-readable problems, [] when the
// card is fit for a peer agent (or a registry reviewer) to read. The route
// serves this verdict beside the card so a broken card is visible, never
// silent (the G-04 validator pattern).
export function validateAgentCard(card, origin) {
  const o = base(origin);
  const problems = [];
  if (!card || typeof card !== 'object') return ['agent card is missing'];
  if (card.protocolVersion !== A2A_PROTOCOL_VERSION) problems.push(`protocolVersion is not ${A2A_PROTOCOL_VERSION}`);
  if (!card.name) problems.push('name missing');
  if (!card.description || card.description.length < 100) problems.push('description missing or under 100 chars');
  if (card.url !== `${o}/a2a`) problems.push('url is not this origin\'s /a2a delegation endpoint');
  if (card.preferredTransport !== 'JSONRPC') problems.push('preferredTransport is not JSONRPC');
  if (card.documentationUrl !== `${o}/connect-ai`) problems.push('documentationUrl is not the live /connect-ai page');
  const caps = card.capabilities || {};
  if (caps.streaming !== false) problems.push('capabilities.streaming must stay false — the delegation endpoint does not stream');
  if (caps.pushNotifications !== false) problems.push('capabilities.pushNotifications must stay false — no push notification config is served');
  const ids = (card.skills || []).map((s) => s.id);
  for (const id of A2A_SKILL_IDS) if (!ids.includes(id)) problems.push(`skill missing: ${id}`);
  for (const s of card.skills || []) {
    if (!s.name) problems.push(`${s.id}: skill name missing`);
    if (!s.description || s.description.length < 40) problems.push(`${s.id}: skill description missing or under 40 chars`);
    if (!Array.isArray(s.tags) || s.tags.length < 2) problems.push(`${s.id}: skill tags too thin`);
    if (!Array.isArray(s.examples) || !s.examples.length) problems.push(`${s.id}: skill examples missing`);
  }
  const schemes = card.securitySchemes || {};
  if (schemes.bearer?.scheme !== 'bearer') problems.push('bearer security scheme missing');
  if (schemes.oauth2?.type !== 'oauth2') problems.push('oauth2 security scheme missing');
  else {
    const flow = schemes.oauth2.flows?.authorizationCode || {};
    if (flow.authorizationUrl !== `${o}/oauth/authorize`) problems.push('oauth2 authorizationUrl is not this origin\'s /oauth/authorize');
    if (flow.tokenUrl !== `${o}/oauth/token`) problems.push('oauth2 tokenUrl is not this origin\'s /oauth/token');
  }
  if (card.supportsAuthenticatedExtendedCard !== false) problems.push('supportsAuthenticatedExtendedCard must stay false — no extended card is served');
  return problems;
}

// The text of an A2A Message: the `text` parts joined, in order. Both part
// spellings are read — `kind: 'text'` (A2A 0.3) and `type: 'text'` (0.2
// clients) — because a delegating peer may speak either.
export function extractMessageText(message) {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  return parts
    .filter((p) => p && (p.kind === 'text' || p.type === 'text') && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();
}

// Which skill a delegation names: message.metadata.skillId / skill_id, or
// a top-level skillId on the message. Returns the id when it is one of the
// card's skills, and null otherwise (unnamed or unknown) so the route can
// refuse plainly instead of guessing what the peer meant.
export function resolveSkillId(message) {
  if (!message || typeof message !== 'object') return null;
  const raw = message.metadata?.skillId ?? message.metadata?.skill_id ?? message.skillId ?? message.skill_id ?? null;
  if (raw == null) return null;
  const id = String(raw).trim().toLowerCase();
  return A2A_SKILL_IDS.includes(id) ? id : null;
}

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const iso = (v) => { const d = v instanceof Date ? v : new Date(v); return Number.isNaN(d.getTime()) ? undefined : d.toISOString(); };

// One stored delegation row -> the A2A Task object peers poll. The stored
// message becomes the task history; a stored result summary becomes a
// single text artifact. An unrecognized stored state surfaces as the
// spec's 'unknown', never as an invented state.
export function a2aTaskFromRow(row) {
  if (!row) return null;
  const state = A2A_TASK_STATES.includes(row.state) ? row.state : 'unknown';
  const message = parseJson(row.message_json);
  const result = parseJson(row.result_json);
  const artifacts = [];
  if (result && typeof result.summary === 'string' && result.summary) {
    artifacts.push({
      artifactId: `a2a-result-${row.task_id}`,
      name: 'result',
      parts: [{ kind: 'text', text: result.summary }],
    });
  }
  return {
    id: String(row.task_id),
    contextId: row.context_id ? String(row.context_id) : String(row.task_id),
    status: { state, timestamp: iso(row.updated_at) || iso(row.created_at) },
    artifacts,
    history: message ? [message] : [],
    metadata: {
      skill_id: row.skill_id || null,
      project_id: row.project_id == null ? null : Number(row.project_id),
      rankhub: 'a2a-task-v1',
    },
  };
}
