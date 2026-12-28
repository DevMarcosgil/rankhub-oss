# A2A — Agent Card + Delegation Surface (G-03)

RankHub speaks the Agent2Agent (A2A) protocol so peer agents can discover
what RankHub accepts delegation for and hand it bounded tasks. Built Dec 28,
2026. Code: `src/a2a.js` (card + Task mapping, pure), `src/routes/a2a.js`
(serving layer), migration `956_a2a_tasks.sql` (the delegation queue).

## The surfaces

| Surface | Auth | What it is |
|---|---|---|
| `GET /.well-known/agent-card.json` | public, only while `A2A=1` | The A2A Agent Card (protocolVersion 0.3.0): identity, provider, the `/a2a` endpoint, both security schemes, and the skills `estimate`, `dispatch`, `follow-up`. The pure A2A document — no RankHub bookkeeping fields are added to it. |
| `GET /a2a-agent` | public, only while `A2A=1` | Human status page: what the surface is, the skills with examples, the acceptance rules, and the card validator's verdict ("Card check: passed"). |
| `POST /a2a` | scoped `rh_` API key or OAuth 2.1 token (same credentials as `/mcp`) | The JSON-RPC 2.0 delegation endpoint. Not public; unauthenticated calls get a JSON 401. |

Flag: `A2A` — default OFF, `FEATURES_OPT_IN` carry in `scripts/deploy.py`
only, never `FEATURES_ON`. Flag off, the routes are never registered and
none of the paths is in the security PUBLIC set — byte-identical to main.

## JSON-RPC methods (`POST /a2a`)

| Method | Permission (key scope) | Behavior |
|---|---|---|
| `message/send` | `run` | Accepts a delegated task. `params.message` must carry a text part (the brief), `message.metadata.skillId` naming one of the card's skills, and `message.metadata.project` naming a project **in the caller's workspace**. Stores the task in `a2a_tasks` in state `submitted` and returns the A2A Task. Unknown skill, foreign project, or missing brief → `-32602` and nothing is stored. |
| `tasks/get` | `read` | Returns one task in the A2A Task shape (status, history, artifacts, metadata). Unknown id in this workspace → `-32001` (TaskNotFoundError). |
| `tasks/cancel` | `run` | Cancels a non-terminal task. A terminal task (`completed`/`canceled`/`failed`/`rejected`) → `-32002` (TaskNotCancelableError). |
| `tasks/list` | `read` | **RankHub extension** (not an A2A core method): the caller's workspace delegation queue, newest first, `params.pageSize` up to 200. |
| `message/stream` | — | Refused `-32004` (UnsupportedOperationError). The card declares `streaming: false`; the surface keeps that promise. |
| anything else | — | `-32601` MethodNotFound. |

A2A Task states use the spec spellings: `submitted`, `working`,
`input-required`, `completed`, `canceled`, `failed`, `rejected`,
`auth-required`; an unrecognized stored state surfaces as `unknown`.

## What acceptance means — and does not

Acceptance is not execution. A delegated task is an acceptance record in
the workspace's queue. The workspace's own AI works queued tasks under the
existing harness delegation gates (`harness/delegate`, budget envelope,
evaluator, approval queue); customer-facing sends and spends stay behind
the owner's approval exactly as they do for MCP work. Nothing in this
surface sends, publishes, books, or charges by itself.

## Auth notes

- API keys: `Authorization: Bearer <redacted>` — minted by the workspace owner
  in Settings → API & MCP (`/connect-ai` documents the client configs).
  The key's scopes classify per method (see the table) via
  `permissionFor` in `src/security.js`; API-key calls are CSRF-exempt like
  `/mcp`. Session callers go through the normal CSRF flow.
- OAuth 2.1: authorization code + PKCE S256 against `/oauth/authorize` and
  `/oauth/token`, discovery at `/.well-known/oauth-authorization-server`
  (the G-02 floor). OAuth access tokens authenticate as the key path does.

## Not this surface

- The per-project buyer-agent card at `/pros/<domain>/agent.json`
  (SEO_FIELD_2029) describes one business's proof/price-band data. This
  card describes the RankHub agent itself. They coexist; neither replaces
  the other.
- Push notifications and streaming are declared `false` in the card
  because neither is served. If either is ever built, the card, the
  validator (`validateAgentCard` in `src/a2a.js`), and this document
  change in the same commit.

## Owner steps (ops, never executed by a build lane)

1. **Flip the flag when delegation should go live:** set `A2A=1` in
   production `secrets.env` and redeploy, then fetch
   `https://verticalagent.app/.well-known/agent-card.json` and confirm it
   serves, and open `/a2a-agent` and confirm "Card check: passed".
2. **Registry / directory submissions:** if RankHub is ever submitted to
   an A2A registry or agent directory, that submission happens on
   RankHub's own account for that registry, by the owner. No code in this
   lane submits anything anywhere, and no surface claims a listing.
3. **First real peer delegation:** mint a scoped key for the peer
   (Settings → API & MCP, `read`+`run` is enough to delegate and poll),
   share the card URL, and watch the first task land in `tasks/list`
   before widening the key's scopes.
