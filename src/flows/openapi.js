// OpenAPI 3.1 Specification Generator for RankHub Flows (74 Gated Routes)
// Dynamically describes core workflow, execution, Data Tables, Variables, Forms,
// Credentials, Approvals, Releases, Linter, DLQ, Audit, and Webhook endpoints.

export function buildRankHubFlowsOpenApiSpec({ baseUrl = 'https://ops.example.com', nodeCount = 50, routeCount = 74 } = {}) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'RankHub Flows API (n8n 3.x Compatible)',
      version: '1.12.0',
      description: `Native workflow automation engine for RankHub (${nodeCount} built-in nodes + Declarative Custom Node SDK, ${routeCount} gated routes behind RANKHUB_FLOWS=1).`,
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        SessionCookie: { type: 'apiKey', in: 'cookie', name: 'rh_session' },
        CsrfToken: { type: 'apiKey', in: 'header', name: 'X-CSRF-Token' },
        WebhookSignature: { type: 'apiKey', in: 'header', name: 'X-RankHub-Signature-256' },
      },
    },
    paths: {
      '/api/flows': {
        get: { summary: 'List workflows scoped to active workspace & project', responses: { '200': { description: 'Workflow list' } } },
        post: { summary: 'Create a workflow (supports Idempotency-Key & starter template_key)', responses: { '201': { description: 'Workflow created' } } },
      },
      '/api/flows/{id}/test-run': {
        post: { summary: 'Execute a workflow dry-run and return full per-node trace', responses: { '200': { description: 'Execution trace' } } },
      },
      '/api/flows/{id}/lint': {
        post: { summary: 'Run static graph linter & RankHub guardrail analyzer', responses: { '200': { description: 'Lint report' } } },
      },
      '/api/flows/{id}/promote': {
        post: { summary: 'Promote lint-verified workflow snapshot to dev, staging, or prod', responses: { '201': { description: 'Environment release created' } } },
      },
      '/api/flows/{id}/executions/diff': {
        get: { summary: 'Compare two executions side-by-side (status, latency, per-node diffs)', responses: { '200': { description: 'Execution diff' } } },
      },
      '/api/flows/tables': {
        get: { summary: 'List scoped n8n Data Tables', responses: { '200': { description: 'Data tables list' } } },
        post: { summary: 'Create or update a scoped Data Table', responses: { '201': { description: 'Data table created' } } },
      },
      '/api/flows/variables': {
        get: { summary: 'List scoped $vars project variables', responses: { '200': { description: 'Variables list' } } },
        post: { summary: 'Set a project variable', responses: { '201': { description: 'Variable saved' } } },
      },
      '/api/flows/credentials': {
        get: { summary: 'List sealed AES-256-GCM credentials (masked previews only)', responses: { '200': { description: 'Credentials list' } } },
        post: { summary: 'Seal a new credential (owner/admin RBAC)', responses: { '201': { description: 'Credential sealed' } } },
      },
      '/api/flows/custom-nodes': {
        get: { summary: 'List declarative custom.* nodes', responses: { '200': { description: 'Custom nodes list' } } },
        post: { summary: 'Register a sandboxed declarative custom node manifest', responses: { '201': { description: 'Custom node registered' } } },
      },
      '/api/flows/dlq': {
        get: { summary: 'List Dead-Letter Queue items & concurrency worker stats', responses: { '200': { description: 'DLQ list' } } },
      },
      '/api/flows/insights': {
        get: { summary: 'Get execution analytics & time-saved insights', responses: { '200': { description: 'Insights summary' } } },
      },
      '/api/flows/audit': {
        get: { summary: 'Read immutable RBAC-gated audit log', responses: { '200': { description: 'Audit entries' } } },
      },
      '/api/flows/events/recent': {
        get: { summary: 'Fetch recent scoped execution telemetry events', responses: { '200': { description: 'Recent events' } } },
      },
      '/api/flows/openapi.json': {
        get: { summary: 'Retrieve this OpenAPI 3.1 specification', responses: { '200': { description: 'OpenAPI 3.1 JSON' } } },
      },
      '/webhooks/flows/{token}': {
        post: { summary: 'Trigger an active webhook workflow (supports Respond-to-Webhook)', responses: { '202': { description: 'Accepted' } } },
      },
      '/webhooks/flows/resume/{resumeToken}': {
        post: { summary: 'Resume a paused Wait-for-Webhook execution (one-time signed token)', responses: { '200': { description: 'Resumed' } } },
      },
      '/forms/flows/{workspaceId}/{projectId}/{slug}': {
        get: { summary: 'Render public strict-CSP hosted intake form', responses: { '200': { description: 'HTML form' } } },
        post: { summary: 'Submit hosted intake form & launch workflow', responses: { '201': { description: 'Submitted' } } },
      },
    },
  };
}
