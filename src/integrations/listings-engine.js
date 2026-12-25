// Listings engine slot (GHL parity wave 2, lane 18; GHL-361, GHL-363): the agency picks Yext or Uberall to keep a business's
// listings in sync and to report views, clicks and profile completeness. RankHub has no Yext or Uberall account or key today,
// so nothing here calls a provider: scorecard() refuses with kind 'needs_key'. The recap, resale price and engine choice
// around it are real and tested with a fake engine (setEngineFactory). The provider calls are added here when a key exists.
import { config } from '../config.js';

export class ListingsError extends Error {
  constructor(message, { kind = 'other' } = {}) { super(message); this.name = 'ListingsError'; this.kind = kind; }
}
export const engineKeyName = (engine) => (engine === 'uberall' ? 'UBERALL_API_KEY' : 'YEXT_API_KEY');
export const engineConfigured = (engine, env = process.env) => !!env[engineKeyName(engine)] && !!config;

let factory = null;
export const setEngineFactory = (fn) => { factory = fn; };
// -> { scorecard(project) -> [{ site, views, clicks, completeness }] }
export function makeEngine(engine, env = process.env) {
  if (factory) return factory(engine);
  return {
    async scorecard() {
      if (!engineConfigured(engine, env)) throw new ListingsError(`${engine === 'uberall' ? 'Uberall' : 'Yext'} is not connected: ${engineKeyName(engine)} is not set.`, { kind: 'needs_key' });
      throw new ListingsError(`The ${engine} reporting call is not installed yet.`, { kind: 'not_installed' });
    },
  };
}
