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
