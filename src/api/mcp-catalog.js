import { config } from '../config.js';
import { visibleTools } from './mcp-tools.js';

// Both discovery protocols must respect exactly the same server switches.
export const httpFlagOn = key => !!config.crm?.[key] || !!config.seo?.[key] || !!config.harness?.[key] || !!config.flows?.[key] || !!config[key];
export const httpToolList = auth => visibleTools(httpFlagOn).filter(t => runtimeShortcut(auth,t.name)).map(
  ({name,description,inputSchema,annotations})=>({name,description,inputSchema,annotations})
);
import { keysEnabled, keyAllowsTool } from './keys.js';

// Runtime keys enter via the shared dispatcher. Named shortcuts outside that
// boundary cannot supply a current Brief receipt or a verified action intent.
const routes = new Set(['/mcp','/api/v1/mcp-tools','/api/v1/tools',
  '/api/v1/tools/:toolkit/:tool','/api/v1/tools/:toolkit/:tool/schema']);
export const agentRoute = route => routes.has(route);
export const allowsRegistryTool = (auth,key) =>
  !keysEnabled() || auth?.kind !== 'api-key' || (!!auth.apiKey && keyAllowsTool(auth.apiKey.scopes,key));
export function runtimeShortcut(auth,name) {
  if (!config.harness.runtime || auth?.kind !== 'api-key') return true;
  return ['run_tool','list_tools'].includes(name) ||
    (name === 'harness_brief' && allowsRegistryTool(auth,'harness/brief'));
}

// G-13 (2026-12-27): the ADVERTISED MCP surface. Remote MCP clients connect
// with a Bearer api key — there is no session caller on /mcp — and /healthz
// has no caller at all, so the count healthz publishes as mcp_named must be
// the tools/list THIS caller class actually receives, computed through the
// same httpToolList path the server answers with. A plain key (capability
// scopes only, no toolkit/tool allowlist entries) is the canonical external
// caller: keyAllowsTool treats it as unrestricted, so harness_brief is
// listed whenever the brief flag is on.
// Under HARNESS_RUNTIME that list is exactly list_tools + run_tool +
// harness_brief, BY DESIGN (strict runtime: named shortcuts are refused for
// runtime keys; the full catalog stays reachable through run_tool — see
// test/harness.runtime-discovery.test.js). The old healthz formula counted
// visibleTools(httpFlagOn) — the session maximum, 431 in production — while
// an external client's tools/list returned 3, so the advertised number was
// the false side of the split. mcpNamedSessionCount keeps the session
// maximum available under its own honest name. The anti-drift contract is
// test/harness.mcp-surface-contract.test.js.
export const externalMcpAuth = { kind: 'api-key', apiKey: { scopes: ['read'] } };
export const advertisedMcpTools = () => httpToolList(externalMcpAuth);
export const mcpNamedCount = () => advertisedMcpTools().length;
export const mcpNamedSessionCount = () => visibleTools(httpFlagOn).length;
