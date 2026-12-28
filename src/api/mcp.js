// Remote MCP server at POST /mcp (Streamable HTTP, stateless, JSON responses: LiteSpeed on the host buffers
// SSE, so no streams). Same Bearer rh_ key and per-key rate limit as /api/v1. Every MCP tool is a thin call
// into a REST route (re-entered with app.inject as the key user), so the gates, scoping and JSON are the
// API's own. Registry coverage: list_tools + run_tool reach every ia.js tool (SEO, CRM, Field, Property Management, Books, Concierge);
// named tools cover the high-value ones (r14-ops: CRM, jobs, Books, property management). bin/rankhub-mcp.js offers the same tool set over stdio by proxying to the REST API.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { internalHeaders } from '../auth.js';
import { rateCheck } from './keys.js';
import { API_VERSION } from './v1.js';
import { toRestCall, shapeResult, imageResult, SHEET_META_HEADER, toolVisible, visibleTools } from './mcp-tools.js';
import { runtimeShortcut, httpToolList, httpFlagOn as flagOn } from './mcp-catalog.js';
import { logMcpOAuthAudit } from '../oauth/provider.js';

import { config } from '../config.js';

const LEGACY_INSTRUCTIONS = 'RankHub: Semrush-class SEO, local, AI-visibility, content, PR, social and reporting suite, plus the business apps: CRM (leads and quotes, tasks, payments, reviews, lead sources), Field (jobs, estimates, proposals, photos, work orders, timesheets, job profit), Books (P&L, balance sheet, cash flow, A/R and A/P aging, trial balance, general ledger) and Concierge / property management (properties, units, maintenance, moves). Start with list_projects and list_tools (toolkit seo, crm, field, books, concierge, ...), or the Semrush-style flow: list_reports -> get_report_schema -> execute_report (dry_run=true quotes the cost without spending). Reads never spend; pass run=true to allow paid calls (plan caps apply) and confirm=true to publish or send. Named business tools: crm_*, field_*, books_*, pm_*, concierge_*; their writes (books_record_deposit, books_journal_entry, books_mark_ar_paid, field_job_move, field_job_create, field_plan_open, field_plan_scale, field_plan_save, field_plan_analyze, field_plan_upload_link, pm_maintenance_request) need confirm=true. Analyze a plan PDF yourself: field_plan_upload_link (a link to put the PDF on a job; POST to it with curl, or give it to the person) -> field_measures or field_plan (poll until every page is ready) -> field_plan_sheet (look at each sheet as an image, zoom with region). Report what the drawing prints and name the sheet; never estimate a size, area or price. Bank and cards: bank_* (statement text in, preview, import, review, rules, reconcile, spending); every bank_* write needs confirm=true.';

// The MCP instructions a connecting AI reads. With HARNESS_BRIEF off this is exactly the legacy
// string, byte for byte. With it on, a brief-first directive is prepended: the harness_brief call
// is what turns a generic connecting AI into this business's operator for the session.
export function mcpInstructions() {
  if (config.harness?.runtime) return 'Use list_tools to discover allowed operations. Read harness/brief with run_tool and an explicit project first. Put the returned brief_receipt inside args on writes, with the same project and session. Refresh after 15 minutes or on brief_required. A queued action is pending human review. Never repeat an uncertain write. Check harness/delegate-progress for verified outcomes.';
  if (!config.harness?.brief) return LEGACY_INSTRUCTIONS;
  return 'Before anything else, call harness_brief for the project you are working in: it returns the business constitution, current state, and your standing orders for this session \u2014 what the business is, what needs attention, what you may do on your own, and what needs the owner\'s approval. Work from the brief. If it names a constitution version, that version governs this session even if the owner edits the constitution mid-session; the next session\'s brief picks up the new version.\n\n' + LEGACY_INSTRUCTIONS;
}

// G-02: the capability scope a tool call needs, from the tool's own annotations (a read-only
// tool needs `read`; the paid runner needs `run`; everything else that changes state needs
// `write` — publish-level tools are classified again at the REST route they re-enter, exactly
// as before). Used ONLY for OAuth step-up + audit classification: rh_ key callers keep the
// exact legacy path, where the re-entered REST route enforces scopes as it always has.
export function requiredScopeForTool(name) {
  const def = visibleTools(flagOn).find((t) => t.name === name);
  if (!def) return null;
  if (def.annotations?.readOnlyHint) return 'read';
  if (name === 'execute_report') return 'run';
  return 'write';
}

export function buildMcpServer(call, auth) {
  const server = new Server({ name: 'rankhub', version: API_VERSION }, { capabilities: { tools: {} }, instructions: mcpInstructions() });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: httpToolList(auth) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    if (!runtimeShortcut(auth,name)) return {isError:true,content:[{type:'text',text:'Unknown tool. Call tools/list.'}]};
    const rest = toRestCall(name, args);
    if (!rest || !toolVisible(name, flagOn)) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}. Call tools/list.` }] };
    // G-02 (OAuth callers only): scope step-up + the full agent-write audit log. An OAuth grant
    // that lacks the scope a tool needs is refused BEFORE dispatch with an insufficient_scope
    // error naming the scope to re-authorize with (the MCP step-up shape); every OAuth tool
    // call — read, write, allowed or refused — lands one row in mcp_oauth_audit_log.
    if (auth?.oauth) {
      const required = requiredScopeForTool(name);
      const isWrite = !!required && required !== 'read';
      const audit = (status) => logMcpOAuthAudit(auth, { tool: name, isWrite, requiredScope: required, status }).catch(() => {});
      if (required && !(auth.scopes || []).includes(required)) {
        await audit(403);
        return { isError: true, content: [{ type: 'text', text: `insufficient_scope: tool ${name} needs the "${required}" scope, which this grant does not carry. Re-authorize with scope="${required}" added (Protected Resource Metadata: ${config.appUrl}/.well-known/oauth-protected-resource/mcp).` }] };
      }
      if (rest.local) { await audit(409); return rest.local; }
      const res = await call(rest);
      await audit(res?.status ?? null);
      return shapeResult(res, args, name);
    }
    if (rest.local) return rest.local; // r14-ops: answered without a REST call (a write sent without confirm)
    const res = await call(rest);
    return shapeResult(res, args, name);
  });
  return server;
}

export default async function mcpRoutes(app) {
  // One REST call as the authenticated caller (signed internal header: a key keeps its scopes; not rate-counted again).
  const restAs = (auth) => async (rest) => {
    const { method, path, body } = rest;
    const r = await app.inject({ method, url: path, headers: { ...internalHeaders(auth), 'content-type': 'application/json' }, payload: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const img = rest.binary ? imageResult(rest, r.statusCode, r.headers['content-type'], r.rawPayload, r.headers[SHEET_META_HEADER]) : null; // plan-api-access: a sheet JPEG
    if (img) return img;
    let json;
    try { json = r.json(); } catch { json = { text: r.body.slice(0, 20000) }; }
    return { status: r.statusCode, body: json };
  };

  const handler = async (req, reply) => {
    if (!req.auth) {
      // G-02 / RFC 9728 §5.1: the challenge points the client at this resource's Protected
      // Resource Metadata, where it finds the authorization server and the scopes on offer.
      return reply.code(401).header('WWW-Authenticate', `Bearer resource_metadata="${config.appUrl}/.well-known/oauth-protected-resource/mcp", scope="read run write publish"`).send({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: send Authorization: Bearer rh_<key> (Settings > API keys) or an OAuth access token (see /.well-known/oauth-protected-resource/mcp).' }, id: null });
    }
    if (req.auth.apiKey && !req.auth.internal) {
      const r = rateCheck(req.auth.apiKey);
      if (!r.ok) return reply.code(429).header('Retry-After', r.resetSec).send({ jsonrpc: '2.0', error: { code: -32029, message: `Rate limit ${r.limit}/min for this key. Retry in ${r.resetSec}s.` }, id: null });
    }
    if (req.method !== 'POST') {
      return reply.code(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Stateless server: use POST (no SSE stream, no sessions).' }, id: null });
    }
    const server = buildMcpServer(restAs(req.auth), req.auth);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (e) {
      req.log.error({ err: e }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
      }
    }
  };
  app.post('/mcp', handler);
  app.get('/mcp', handler);
  app.delete('/mcp', handler);
}
