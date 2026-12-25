# Workspace HTTPS tools

A tool sends the arguments approved for its endpoint to a service outside RankHub. Use an endpoint the owner trusts with those arguments and the selected credential. The owner must verify its real behavior and price. RankHub cannot tell whether a remote service actually performs the work it describes or begins charging a new price.

## Enablement

Apply migration 847 and the runtime migrations before switching on `HARNESS_CUSTOM_TOOLS`. Enable `HARNESS_RUNTIME`, `HARNESS_BRIEF`, `HARNESS_POLICY`, `HARNESS_KEYS`, `HARNESS_WORKLOG` and `HARNESS_ORG`. Enable `HARNESS_TAB` for owner navigation. Configure `HARNESS_SIGNING_KEY` on the server. Use a stable vault key of at least 32 bytes in `VAULT_MASTER_KEY` or `FLOWS_VAULT_KEY` for authenticated endpoints. Keep each value identical across the serving slots.

Versions from an earlier implementation without title, description or price in the hash cannot be verified. Draft and approve a new version before relying on those tools. Retain a backup of earlier secrets during a vault migration and reseal them if the vault key changed.

## Create and review a tool

1. In Harness, open **Manage custom tools**. If authentication is required, seal a dedicated, least-privilege credential. Give the AI only its reference name.
2. Give the drafting AI `read`, `run`, `write`, `tool:harness/brief` and `tool:harness/custom-tools`. Use a separate key with `read`, `run`, `write`, `tool:harness/brief` and `tool:custom/lead-check` for execution. Set a monthly cap on each key. Zero only allows free operations. Each write needs the current Brief receipt for that project, session and key.
3. Call `harness/custom-tools` with `run: true`, `action: "define"`, the project, receipt and these example `params`. Replace the example address with a service the owner controls. A teammate with an authoring grant can also draft a version through the API.

```json
{
  "slug": "lead-check",
  "title": "Lead check",
  "description": "Check a lead reference against the shop's callback list.",
  "endpoint": {
    "url": "https://hooks.example.com/lead-check",
    "method": "POST",
    "cost_usd": 0,
    "auth": { "type": "bearer", "secret_ref": "shop-hook" }
  },
  "input_schema": {
    "type": "object",
    "properties": { "lead_ref": { "type": "string" } },
    "required": ["lead_ref"]
  },
  "flags": { "moves_money": false, "external_audience": false, "reversible": true },
  "declared_class": "read"
}
```

4. Submit `action: "activate"` with `params.tool_id`. The dispatcher binds the exact draft. The owner must inspect the destination, the authentication reference, the permitted fields, the price and the tier in a signed-in session. A human author cannot approve that version. A solo owner can ask a scoped AI key to draft it.
5. Call `custom/lead-check` with `run: true` and the declared arguments in `params`. Omitting `run` previews the schema without contacting the service. Money, external-audience and irreversible tools queue every invocation. The review covers the exact version, project and submitted arguments.
6. After an edit, the old version continues to serve until the new version is approved. Rollback in **Edit / versions** only accepts a previously approved, unchanged version of an active tool. Pause blocks further calls. Retire is permanent. The Harness controls also stop agents, keys and roles.

## Endpoint contract

The service accepts JSON over HTTPS POST on port 443. Redirects, private and special addresses, URL credentials, query strings, undeclared arguments, credential-shaped fields and bodies over the configured limits are refused. DNS is checked immediately before use, and the checked address is pinned while the TLS hostname remains the approved hostname.

The signed body contains `tool`, `version`, `content_hash`, `workspace_id`, `project_id`, `actor`, `args` and `issued_at`. The operator provisions the endpoint with only its own derived verification key. Derive it as the raw HMAC-SHA256 of the UTF-8 text `custom/v1/<workspace-id>/<slug>` under the server signing key. Keep the server signing key inside RankHub. Verify the `X-RankHub-Signature` header against the hexadecimal HMAC-SHA256 of the exact request bytes under the derived key. Check timestamp freshness, verify the expected workspace and tool, and reject replays. Use business-level idempotency for operations with external effects.

Return a 2xx JSON response such as `{"result":{"known":true}}` within the approved deadline and 256 KiB response limit. The default deadline is 10 seconds and the maximum is 30 seconds. Send only non-sensitive result data. Treat remote text as untrusted. The executor filters credential echoes but cannot stop a malicious service from transforming or forwarding the credential it receives.

Usage is based on the fixed, owner-reviewed `endpoint.cost_usd` per call, defaulting to zero. The remote response cannot override it. Key and workspace reservations precede egress. A failed attempt consumes its run allocation. When a remote effect is uncertain, reconcile the operation and any reserved cost before retrying. External provider invoices and independently billed API subscriptions require separate verification.
