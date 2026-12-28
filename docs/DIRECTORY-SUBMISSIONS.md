# Agent-directory submissions (G-04)

RankHub's listings in the three AI agent directories — ChatGPT Apps, the
Claude Connectors directory, and Microsoft Copilot — are packaged in code
and submitted by hand. This file is the runbook for the hand part.

## What ships in the repo

- `src/agent-directory.js` — ONE canonical listing (name, tagline,
  descriptions, categories, capabilities, legal/support links, icon) plus
  every directory document derived from it: the MCP Server Card, the three
  listing records, the Copilot app manifest (Teams format 1.17) and the
  Copilot API plugin document. `validateDirectoryPackage()` is the
  review-readiness gate; the pure test pins it.
- `src/routes/agent-directory.js` — serves the documents behind the
  `AGENT_DIRECTORY` flag (deploy.py FEATURES_OPT_IN, default OFF):
  - `GET /.well-known/mcp/server-card.json`
  - `GET /.well-known/agent-directory.json` (package + validation verdict)
  - `GET /copilot-manifest.json`
  - `GET /copilot-plugin.json`
  - `GET /directories` (public status page — honest states only)
- Tool annotations: every tool on the MCP surface carries explicit
  `readOnlyHint` / `destructiveHint` / `openWorldHint` (normalized at load
  in `src/api/mcp-tools.js`) — both OpenAI and Anthropic review these.

## Before any submission (owner)

1. Set `AGENT_DIRECTORY=1` in the production `secrets.env` and redeploy, so
   reviewers can fetch the package from the live origin.
2. Open `/.well-known/agent-directory.json` on production and confirm
   `validation.ok` is `true`. If it is not, fix the listing in
   `src/agent-directory.js` — never edit a directory's copy of the fields
   by hand; the package is the single source.

## ChatGPT Apps (OpenAI)

Account: RankHub's own OpenAI developer account — private-only, never
shared, never the workspace login.

1. In the OpenAI developer console, create the app (Apps SDK) pointing at
   the MCP endpoint `https://verticalagent.app/mcp`.
2. Auth: OAuth 2.1 (the server advertises RFC 9728 protected-resource
   metadata and RFC 7591 dynamic registration; PKCE S256 is mandatory) —
   or, where the form asks, the scoped API-key path.
3. Paste the listing fields from `listings.chatgpt` in the served package:
   display name, short/long description, categories, capabilities,
   privacy / terms / support URLs, icon (`/icon-512.png`).
4. Submit for review. Review notes are pre-written in
   `listings.chatgpt.submission.reviewNotes`.

## Claude Connectors directory (Anthropic)

Account: RankHub's own Anthropic account — private-only.

1. Submit the remote MCP server `https://verticalagent.app/mcp` through
   the connector directory submission form.
2. Listing fields from `listings.claude` in the served package.
3. The review questionnaire answers are pre-written in
   `listings.claude.submission.reviewNotes` (authorization floor, consent,
   step-up scopes, per-client write audit log — all G-02).

## Microsoft Copilot (Partner Center)

Account: RankHub's own Microsoft Partner Center account — private-only.

1. Register the app in Partner Center; it issues the real app GUID.
2. Replace `copilotAppIdPlaceholder` in `src/agent-directory.js` with the
   issued GUID (one line; the validator accepts any GUID shape but the
   package must carry the real one before upload).
3. Build the package zip: `copilot-manifest.json` content (served at
   `/copilot-manifest.json`) as `manifest.json`, plus `color.png` =
   `public/icon-512.png` and `outline.png` = `public/icon-192.png`.
4. Upload the package and submit for validation. The declarative agent's
   API plugin is served live at `/copilot-plugin.json`; its runtime reads
   the OpenAPI document at `/api/v1/openapi.json` and authenticates with
   the user's own scoped RankHub API key (plugin vault).

## Rules

- Submission accounts are PRIVATE-ONLY (gap analysis G-04 parity note):
  credentials, consoles and review correspondence never enter this repo or
  the OSS port.
- Until a directory actually approves a submission, every surface says
  "package ready" — never "listed". When one lands, update the listing's
  `submission.state` in `src/agent-directory.js` in the same change that
  records the proof, and note it in the gate pack.
