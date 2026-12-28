#!/usr/bin/env node
// RankHub MCP over stdio, for local Claude Code (or any MCP client) when a remote HTTP server is not wanted.
// Same tool set as https://ops.example.com/mcp; every call is proxied to the REST API with your key.
//   RANKHUB_API_KEY=rh_...  (required; Settings > API keys)
//   RANKHUB_URL=https://ops.example.com  (default)
//   claude mcp add rankhub -e RANKHUB_API_KEY=rh_... -- node /path/to/rankhub/bin/rankhub-mcp.js
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MCP_TOOLS, toRestCall, shapeResult, imageResult, SHEET_META_HEADER, visibleTools, toolVisible } from '../src/api/mcp-tools.js';
// W9.2 read tools follow their flags, read from this process's environment (the stdio proxy has no server config).
const W92_ENV = {
  projectContext:'SEO_PROJECT_CONTEXT',fixPack:'SEO_FIX_PACK',fixEngine:'SEO_FIX_ENGINE',field2029:'SEO_FIELD_2029',
  brief:'HARNESS_BRIEF',worklog:'HARNESS_WORKLOG',policy:'HARNESS_POLICY',
  harnessPackagingEnabled:'HARNESS_PACKAGING',sops:'HARNESS_SOPS',delegate:'HARNESS_DELEGATE',
  brain:'HARNESS_BRAIN',brainVaultSync:'BRAIN_VAULT_SYNC',customTools:'HARNESS_CUSTOM_TOOLS',seats:'HARNESS_SEATS',
  fieldCapture:'HARNESS_FIELD_CAPTURE',moneyOut:'HARNESS_MONEY_OUT',detectors:'HARNESS_DETECTORS',
  verticalPacks:'HARNESS_VERTICAL_PACKS',
  routinesEnabled:'FLOWS_ROUTINES',
  socialLibraryApi:'CRM_SOCIAL_LIBRARY_API',socialFailedCopy:'CRM_SOCIAL_FAILED_COPY',
  adsApi:'CRM_ADS_API',socialPlannerApi:'CRM_SOCIAL_PLANNER_API',
  businessLaunch: 'ROS_FULL_SUITE', phoneCountryGuard: 'CRM_PHONE_COUNTRY_GUARD', callReportV2: 'CRM_CALL_REPORT_V2', phonePoolLog: 'CRM_PHONE_POOL_LOG',
  // lane C: phone_messaging and phone_call_hours (PHONE_C_TOOL_ON in src/api/mcp-tools.js)
  phoneMcpRead: 'CRM_PHONE_MCP_READ', smsAnalytics: 'CRM_SMS_ANALYTICS', smsRestrictionLog: 'CRM_SMS_RESTRICTION_LOG', smsQuality: 'CRM_SMS_QUALITY', smsRamp: 'CRM_SMS_RAMP', callHours: 'CRM_CALL_HOURS' };
export const stdioFlagOn = k=>Object.hasOwn(W92_ENV,k) && process.env[W92_ENV[k]]==='1';
const flagOn=stdioFlagOn;

const KEY = process.env.RANKHUB_API_KEY || '';
const BASE = (process.env.RANKHUB_URL || 'https://ops.example.com').replace(/\/$/, '');

export async function restCall(rest, { fetchImpl = globalThis.fetch, base = BASE, key = KEY } = {}) {
  const { method, path, body } = rest;
  if (!key) return { status: 401, body: { error: 'unauthorized', message: 'Set RANKHUB_API_KEY (Settings > API keys).' } };
  const r = await fetchImpl(base + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: rest.binary ? 'image/jpeg, application/json' : 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  if (rest.binary && /^image\//i.test(r.headers.get('content-type') || '')) { // plan-api-access: a sheet JPEG, base64-encoded by imageResult
    const img = imageResult(rest, r.status, r.headers.get('content-type'), Buffer.from(await r.arrayBuffer()), r.headers.get(SHEET_META_HEADER));
    if (img) return img;
  }
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { text: text.slice(0, 20000) }; }
  return { status: r.status, body: json };
}

export function buildStdioServer(call = restCall) {
  const server = new Server({ name: 'rankhub', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: visibleTools(flagOn).map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    const rest = toRestCall(name, args);
    if (!rest || !toolVisible(name, flagOn)) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}. Call tools/list.` }] };
    if (rest.local) return rest.local; // r14-ops: answered without a REST call (a write sent without confirm)
    try {
      return shapeResult(await call(rest), args);
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `RankHub request failed: ${e.message}` }] };
    }
  });
  return server;
}

// Run as a program (not when imported by the tests).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!KEY) console.error('rankhub-mcp: RANKHUB_API_KEY is not set; every call will answer 401.');
  await buildStdioServer().connect(new StdioServerTransport());
}
