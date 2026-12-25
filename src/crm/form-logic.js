// Pure rules for multi-step forms, surveys and quizzes (no database, no imports): which steps a visitor reaches
// (skip rules), and which result bucket a quiz score falls into. src/crm/store.js validates and applies them on the
// server; views/public/crm-form.ejs ships the same rules to the browser so the page and the server agree.
export const MAX_STEP = 10;
export const MAX_RULES = 30;
export const MAX_BUCKETS = 10;

export const stepOf = (f) => f.step || 1;
export const stepsOf = (fields) => [...new Set(fields.map(stepOf))].sort((a, b) => a - b);

// Does a stored answer equal the wanted text? A checkbox answers "yes" or "no".
export function answerMatches(v, want) {
  const w = String(want ?? '');
  if (typeof v === 'boolean') return (v ? 'yes' : 'no') === w.toLowerCase() || String(v) === w;
  return String(v ?? '') === w;
}

// rules: [{ from: step, key: question key, op: 'is' | 'is_not', value, goto: later step number | 'end' }].
// The first rule on a step whose condition holds sends the visitor to its goto; no rule means the next step.
export function routeOf(fields, rules, answers) {
  const steps = stepsOf(fields);
  const active = new Set();
  let i = 0; let disqualified = null;
  while (i < steps.length) {
    const s = steps[i];
    active.add(s);
    const rule = (rules || []).find(r => r.from === s && (answerMatches(answers?.[r.key], r.value) === (r.op !== 'is_not')));
    if (!rule) { i++; continue; }
    if (rule.goto === 'disqualify') { disqualified = rule; break; } // W5.1 GHL-700: the visitor is told why and no opportunity is opened
    if (rule.goto === 'end') break;
    const j = steps.indexOf(rule.goto);
    i = j > i ? j : i + 1; // a rule can only move forward
  }
  return { active, disqualified };
}
export const activeSteps = (fields, rules, answers) => routeOf(fields, rules, answers).active;

export function validateRules(input, fields, fail) {
  let rules = input;
  if (typeof rules === 'string') { try { rules = JSON.parse(rules || '[]'); } catch { fail(400, 'Skip rules must be valid JSON'); } }
  if (rules == null) return [];
  if (!Array.isArray(rules) || rules.length > MAX_RULES) fail(400, `Use up to ${MAX_RULES} skip rules`);
  const steps = stepsOf(fields);
  return rules.map(r => {
    if (!r || typeof r !== 'object') fail(400, 'Each skip rule needs a step, a question and a destination');
    const from = Number(r.from);
    const q = fields.find(f => f.key === String(r.key));
    if (!steps.includes(from)) fail(400, 'A skip rule must start at a step that has questions');
    if (!q || stepOf(q) > from) fail(400, 'A skip rule can only look at questions on its own step or an earlier one');
    const goto = r.goto === 'end' || r.goto === 'disqualify' ? r.goto : Number(r.goto);
    if (typeof goto === 'number' && !(steps.includes(goto) && goto > from)) fail(400, 'A skip rule can only jump forward to an existing step, to the end, or disqualify');
    const message = goto === 'disqualify' ? String(r.message ?? '').trim().slice(0, 300) : '';
    return { from, key: q.key, op: r.op === 'is_not' ? 'is_not' : 'is', value: String(r.value ?? '').slice(0, 120), goto, ...(message ? { message } : {}) };
  });
}

export function validateBuckets(input, fail) {
  let list = input;
  if (typeof list === 'string') { try { list = JSON.parse(list || '[]'); } catch { fail(400, 'Result ranges must be valid JSON'); } }
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > MAX_BUCKETS) fail(400, `Use up to ${MAX_BUCKETS} result ranges`);
  const out = list.map(b => {
    if (!b || typeof b !== 'object') fail(400, 'Each result range needs a title and a score range');
    const title = String(b.title ?? '').trim();
    if (!title || title.length > 120) fail(400, 'A result range needs a title of 1 to 120 characters');
    const min = Number(b.min); const max = Number(b.max);
    if (!Number.isInteger(min) || !Number.isInteger(max) || Math.abs(min) > 100000 || Math.abs(max) > 100000 || min > max) fail(400, 'A result range needs whole-number scores, lowest first');
    const message = String(b.message ?? '').trim().slice(0, 500);
    return { title, min, max, message };
  });
  const sorted = [...out].sort((a, b) => a.min - b.min);
  for (let i = 1; i < sorted.length; i++) if (sorted[i].min <= sorted[i - 1].max) fail(400, 'Result ranges cannot overlap');
  return sorted;
}

export function bucketOf(buckets, score) {
  if (score == null) return null;
  return (buckets || []).find(b => score >= b.min && score <= b.max) || null;
}
