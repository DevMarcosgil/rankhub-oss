# RankHub contractor runtime

An owner can give a supported model an assignment for one customer in either Harness tab. An external client can also supply its own typed plan over MCP or REST. The queue worker checks authority, executes supported steps, waits for decisions and reads records back after the browser or client closes. Revoking a key stops future work under that key. An external goal without typed operations creates a manual checklist. Caller-reported completion is labelled reported in strict mode.

## Before enabling

1. Use an isolated deployment first. Apply the full migration set through 851 with the normal migrator. The Harness migrations cover 847 for HTTPS custom tools (848 for sandboxed code tools), 849 for seat profiles, 850 for owner controls and 851 for planner connections and assignments. Check the migration ledger for filename or checksum collisions before running it.
2. Set HARNESS_RUNTIME, HARNESS_BRIEF, HARNESS_POLICY, HARNESS_WORKLOG, HARNESS_KEYS, HARNESS_ORG, HARNESS_DELEGATE, HARNESS_SOPS and HARNESS_TAB to 1 in both web slots and the queue worker. Provision the same protected HARNESS_SIGNING_KEY in all three environments. Never put the value in the repository. Confirm hosts and DB use consistent UTC time.
3. Inventory API clients before enabling. This is a deployment switch affecting all bearer keys, including integrations. The runtime limits those keys to MCP, the tool catalog, schema and the shared tool runner. Other REST routes, direct page requests, named shortcuts outside the runner and CSV exports are unavailable to those keys. Do not enable on a shared production slot until existing integrations have moved or have their own deployment.
4. For external AI clients use **Harness → Create a key**. Issue a workspace key with read, run and write permissions, the correct business permissions and explicit grants for harness/brief, harness/delegate, harness/delegate-progress and only the relevant step tools. Set a monthly limit. Zero permits free work only. A whole toolkit includes its future tools. The strict transport rejects master or OAuth credentials, implicit full access and blank budgets. Replace legacy keys before rollout. A human owner signs in separately.
5. Verify the queue worker can claim harness_delegate_step after a restart. Run the pilot on disposable, non-delivering records. Confirm controls in both Classic and ROS and verify activity history from the owner session.

## First assignment in Classic or ROS

1. Enable HARNESS_GOALS on the worker and both web slots. Set the same private random VAULT_MASTER_KEY of at least 32 bytes on all three. FLOWS_VAULT_KEY is a fallback. Back up the key separately. Keep it stable or explicitly reconnect after rotation. Run the [read-only preflight](harness-preflight.md) before starting any traffic.
2. Sign in directly as the owner. Open Harness on the intended project and choose **Connect your AI**. Select a [supported model](harness-models.md), supply an API key and a monthly connection limit, and review the data disclosure. A consumer chat subscription alone does not supply an API key. Saving seals the credential and creates an internal scoped identity. Saving does not contact the provider or prove access.
3. Select a test contact under **Give your AI a job**. Enter “Create a task to inspect the roof.” Select **Start assignment** once. A real assignment incurs API charges. The provider receives only the goal and selected context described in the form. RankHub checks the signed Brief first. The model can propose up to eight steps and has no direct tool access. Compatible steps can run immediately. This feature has no outbound send, money transfer, arbitrary code, direct file access or automatic retry of a questionable provider call.
4. Refresh status. Review the planned steps, amount or hold, run number and receipts. Open the task in CRM and compare its title and customer. A model clarification requires a new assignment. Another active run can delay work on the same project. The role and API controls also apply to managed operations. An owner can pause AI planning, an individual key, a run, a tool or the entire workspace. A pause is reversible. A stop bars earlier work even after resuming. Neither can retract an external request already accepted.
5. A reserved or uncertain charge counts against the budget until reconciled. The planner estimates maximum cost before a call using fixed token prices, then settles reported usage. Compare with the provider invoice before releasing holds. Replacing or disconnecting a connection revokes the prior internal key. A replacement starts a new key allowance. Workspace caps still apply. Only one connection is active per project.

For additional functionality see [approved HTTPS tools](harness-custom-tools.md) and [independent verification](harness-anchors.md). Each is separately opt-in. The work log export covers the entire workspace and contains business data. Protect it accordingly.

## External agent contract

Use MCP list_tools and run_tool or the equivalent POST /api/v1/tools/{toolkit}/{tool} routes. Put the operation key in tool and the body in args. For MCP writes put run=true at the outer level. Keep the returned Brief receipt private. It authenticates a snapshot fetch and cannot establish that a model understood the contents.

Name a project explicitly on every tool read and write. On POST put it in the body. First call harness/brief with the project ID and optional session label. Check the business state and standing instructions. Ask for missing facts. A receipt expires after 15 minutes and is bound to the project, key, session, policy and constitution. Refresh on brief_required. Session labels are caller-provided.

Example MCP arguments for a saved customer, using illustrative IDs that must be replaced with real scoped records

~~~json
{
  "tool": "harness/delegate",
  "run": true,
  "args": {
    "project": 42,
    "session": "morning",
    "brief_receipt": "<receipt from harness/brief>",
    "action": "create",
    "params": {
      "request_id": "followup-20261217-156",
      "goal": "Prepare a follow-up and leave it for review",
      "tool_families": ["crm"],
      "tasks": [
        {"operation":"crm/tasks.create","title":"Check missing measurements","contact_id":156},
        {"operation":"crm/conversations.draft","title":"Prepare reply","conversation_id":184,"body":"Can we confirm the appointment time?"}
      ]
    }
  }
}
~~~

Use a stable request_id of 8–100 characters for each logical request. Retrying an unchanged plan with the same key and project returns the original run. A changed plan needs a fresh ID. Without an ID there is no submission-level deduplication. The client must check existing jobs before submitting a different request for the same lead.

Read harness/delegate-progress using the same project and params.run_id. Follow the returned status and item evidence. Exactly one active run is allowed per project. Plans may contain up to 30 typed operations. Every task requires a title.

| Operation | Additional inputs | Verification |
|---|---|---|
| crm/contacts.new-job | contact_id, address | Persisted field job with matching contact and address |
| crm/tasks.create | contact_id, optional due_date in YYYY-MM-DD | Persisted contact task, title and date |
| crm/payments.create-document | contact_id, field_job_id, template_id, template_revision | Existing job and active template, draft estimate, line sum and total in cents |
| crm/conversations.draft | conversation_id, body, optional invoice_id | Saved outbound draft. With invoice_id, an overdue balance on the same contact is required before and after drafting |
| harness/sop-get | slug, version | Current approved procedure at the requested version. This reads a procedure and does not execute prose |

To price a new job in one submission, put the estimate immediately after the job step and set its field_job_id to the literal string `previous_job`. Both steps must name the same contact. The worker reads back the saved job and substitutes its verified ID before dispatching the estimate for its own policy decision. It never chooses the latest job on the account. No other parameter interpolation is supported. For an existing job always specify its ID. The reminder operation does not deliver the message. Review proposed drafts and business facts independently.

Example assignment with a saved template and illustrative IDs

~~~json
[
  {"operation":"crm/contacts.new-job","title":"Open repair job","contact_id":156,"address":"12 Main St"},
  {"operation":"crm/payments.create-document","title":"Roof repair","contact_id":156,"field_job_id":"previous_job","template_id":4,"template_revision":2}
]
~~~

## Failure and recovery

- A 202 response is awaiting a human decision. Review the exact operation on the owner screen. A changed payload, expired decision, changed policy or revoked requester must not be reused.
- A 423 response means the operation is paused or stopped. Resume in the owner screen after investigating. A stop invalidates older work. It cannot undo an already accepted external operation.
- If a handler may have run without a receipt, reconcile actual records first. Never blindly resubmit. A failed or uncertain result needs human review. A worker interrupted with a saved resource receipt checks the record again.
- Keep strict mode enabled while draining. Before rollback pause AI, stop affected runs, revoke active keys and reconcile outstanding approvals. Disabling the flag removes the strict API boundary. Do not use switching it off as an emergency stop.
- Signed daily checkpoints are stored in the business database. Retain independent copies for external comparison. The server secret and database together remain a trust boundary. No independent time authority or off-host immutable storage is configured by this change.

## Acceptance

Use a dedicated test database. Run one file at a time through scripts/quiet.mjs. Start with test/harness.runtime-mcp.test.js, test/harness.runtime-integration.test.js, test/harness.delegated-worker.test.js and test/harness.controls-db.test.js. Include policy, key, work log, tab and flag-off suites on the exact deployment candidate. Test restart, concurrent requests, approval expiry, key revocation, pause and stop. Keep delivery and paid services disabled for the fixture.
