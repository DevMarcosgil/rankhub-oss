/**
 * Shared Project Context for MCP Agents (versioned patch operations).
 * Gives every SEO/content agent one authoritative brief of goals, positioning,
 * competitors, key money pages, and compliance/brand rules.
 */

const ALLOWED_KEYS = new Set([
  'scope',
  'goals',
  'positioning',
  'competitors',
  'key_pages',
  'brand_rules',
  'preferences',
]);

export function createEmptyProjectContext() {
  return {
    version: 1,
    context: {
      scope: '',
      goals: [],
      positioning: '',
      competitors: [],
      key_pages: [],
      brand_rules: [],
      preferences: {},
    },
  };
}

/**
 * Applies deterministic patch ops (set | add | remove) and increments version.
 */
export function applyContextPatch(currentState, ops = []) {
  const base = currentState?.context ? structuredClone(currentState) : createEmptyProjectContext();

  for (const op of ops) {
    if (!op || !ALLOWED_KEYS.has(op.field)) {
      throw new Error(`Disallowed project context field: ${op?.field}`);
    }
    if (op.op === 'set') {
      base.context[op.field] = op.value;
    } else if (op.op === 'add') {
      if (!Array.isArray(base.context[op.field])) {
        throw new Error(`Cannot 'add' to non-array field: ${op.field}`);
      }
      if (!base.context[op.field].includes(op.value)) {
        base.context[op.field].push(op.value);
      }
    } else if (op.op === 'remove') {
      if (!Array.isArray(base.context[op.field])) {
        throw new Error(`Cannot 'remove' from non-array field: ${op.field}`);
      }
      base.context[op.field] = base.context[op.field].filter((item) => item !== op.value);
    } else {
      throw new Error(`Unknown patch op: ${op.op}`);
    }
  }

  base.version = Number(base.version || 0) + 1;
  return base;
}
