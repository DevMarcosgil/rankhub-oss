# Owner goal model adapters

An owner chooses one API model and submits a goal for one contact. The provider receives a single planning request. The adapter returns up to eight typed steps or a clarification of at most 400 characters with no steps. The model gets no RankHub credentials or callable tools. The worker owns project access, budget reservations, approvals and execution.

## Provider choices

These are standard text rates in USD per **million tokens**, checked December 17, 2026. Update the table, the frozen registry in `src/harness/model-planner.js` and the request tests together when provider terms change.

| Model and rate source | API model | Input | Output | Request format |
| --- | --- | ---: | ---: | --- |
| [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | `gpt-5.4-mini` | $0.75 | $4.50 | [Responses with strict JSON schema](https://developers.openai.com/api/docs/guides/structured-outputs), `store: false` |
| [Claude Haiku 4.5](https://platform.claude.com/docs/en/models/haiku-4-5/overview) | `claude-haiku-4-5-20251001` | $1.00 | $5.00 | [Messages with output_config.format](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) |
| [Gemini 3.1 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite) | `gemini-3.1-flash-lite` | $0.25 | $1.50 | [generateContent with responseJsonSchema](https://ai.google.dev/api/generate-content) |

Claude Haiku 4.5 is a legacy model. Check [Anthropic's availability table](https://platform.claude.com/docs/en/about-claude/model-deprecations) before release. Each choice requires API access to the specified model. A failed request never falls back to a different provider.

## Data and authority

The worker should construct the context from current records scoped to the selected workspace, project and contact. Pass numeric positive IDs and versions and supply empty arrays for unavailable record groups. Include only eligible overdue invoices, current procedures and usable estimate templates.

- The goal can contain up to 2,000 characters. The selected contact contributes an ID and name.
- The brief contributes today's date, constitution version, standing rules and services. Object entries in rules and services are serialized in full, so choose only shareable fields upstream.
- Jobs contribute IDs and addresses. Conversations contribute IDs and channels. Invoices contribute IDs and due dates.
- Templates contribute IDs, names and revisions. Procedures contribute slugs and versions.
- The planner sends these data and its instructions to the selected external provider. Keep passwords, secrets and unrelated customer information out of free text. Pattern checks can miss sensitive content.

Allowed proposals include creating a follow-up task, opening a job at an address supplied in the goal, drafting a message, preparing an estimate from an existing job and template revision, and reading a procedure version. The model cannot supply a price field, destination URL, recipient override, send operation or approval. Draft text filters reject common currency amounts, credential patterns, markup and links. They cannot determine whether every statement or promise in a draft is true. Review the content before sending.

`checkedPlan(JSON.stringify({tasks, blocked: null}), {goal, context})` rechecks stored operations with the same local validator. Refresh scope and authorization before execution. ID checks alone cannot prove business intent or prevent records changing after planning.

## Budgets and failures

Use `maxPlannerCostUsd` before making the request. The reservation counts one input token per byte of the complete serialized request plus 1,024 tokens for overhead and 2,048 output tokens including reasoning. This is a conservative estimate at the listed rates. Provider price changes, account terms and provider-added processing can affect the actual bill. The provider's billing record is authoritative.

`plannerCostUsd` multiplies the provider's input and output counts by the listed rates and rounds the total up to the next millionth of a dollar. Gemini output includes thought tokens. Claude cache activity is unexpected and rejected. A missing, invalid or excessive count fails closed. The model's JSON cannot provide billing data. A clarification still consumes tokens.

Only fixed HTTPS endpoints receive the API key, in a header. Redirects are refused. The adapter limits the request to 32 KiB, the response to 64 KiB and elapsed time to 25 seconds. It does not retry. If a request may have reached the provider and cannot be reconciled, retain the reservation for review. A timeout or invalid plan can still incur charges.

## Verification

Run `node scripts/quiet.mjs -- node --test test/harness.model-planner.test.js`. The suite uses synthetic records and local transport fixtures. A release check with authorized provider accounts must separately confirm model access, schema compatibility, latency and actual usage against the provider's billing record.
