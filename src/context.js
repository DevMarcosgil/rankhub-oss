import { AsyncLocalStorage } from 'node:async_hooks';

const execution = new AsyncLocalStorage();
export function currentContext() { return execution.getStore() || {}; }

// Requests and jobs share this boundary. Credentials never live in module globals.
// 106: request-scoped flags (skip_automations, actor) layered on the current context for the rest of this call.
export function withFlags(flags, fn) { return execution.run({ ...currentContext(), ...flags }, fn); }

export async function withContext(context, fn) {
  const scope = { ...context };
  if (scope.workspaceId) {
    const { hydrateScope } = await import('./connections.js');
    Object.assign(scope, await hydrateScope(scope));
  }
  return execution.run(scope, fn);
}
