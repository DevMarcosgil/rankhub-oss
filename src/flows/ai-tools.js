// n8n 3.x AI Tool-Calling Loop, Summarization, Structured Extraction & Local RAG Search
// Ship Dark by default (FLOWS_AI_LIVE_ENABLED=0): deterministic, zero-network fallback
// that exercises tool calls and schema extraction safely without leaking secrets.

export function summarizeTextDeterministic(text, maxSentences = 3) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  return sentences.slice(0, Math.max(1, Number(maxSentences) || 3)).join(' ');
}

export function extractStructuredDeterministic(text, schemaFields = []) {
  const src = String(text || '');
  const extracted = {};
  for (const field of schemaFields) {
    const key = typeof field === 'string' ? field : field.name;
    if (!key) continue;
    if (key.includes('email')) {
      const m = src.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      extracted[key] = m ? m[0] : null;
    } else if (key.includes('phone') || key.includes('tel')) {
      const m = src.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/);
      extracted[key] = m ? m[0] : null;
    } else if (key.includes('zip') || key.includes('postal')) {
      const m = src.match(/\b\d{5}(?:-\d{4})?\b/);
      extracted[key] = m ? m[0] : null;
    } else if (key.includes('urgency') || key.includes('priority')) {
      extracted[key] = /emergency|urgent|active leak|flood|fire|safety/i.test(src) ? 'high' : 'normal';
    } else {
      const re = new RegExp(`${key.replace(/_/g, '[\\s_]+')}\\s*[:=]\\s*([^\\n,;]+)`, 'i');
      const m = src.match(re);
      extracted[key] = m ? m[1].trim() : null;
    }
  }
  return extracted;
}

export function scoreTextMatch(query, docText) {
  const qTokens = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (qTokens.length === 0) return 0;
  const hay = String(docText || '').toLowerCase();
  let hits = 0;
  for (const tok of qTokens) {
    if (hay.includes(tok)) hits++;
  }
  return Number((hits / qTokens.length).toFixed(4));
}

export async function runAiToolLoop({
  prompt,
  tools = [],
  toolExecutors = {},
  maxIterations = 3,
  aiLiveEnabled = false,
  llmAdapter = null,
}) {
  const trace = [];
  if (aiLiveEnabled && typeof llmAdapter?.callWithTools === 'function') {
    const liveRes = await llmAdapter.callWithTools({ prompt, tools, maxIterations });
    return { mode: 'live', ...liveRes };
  }

  // Deterministic Ship-Dark tool-calling simulation: invokes matching registered tools safely
  const lower = String(prompt || '').toLowerCase();
  let iterations = 0;
  for (const tool of tools) {
    if (iterations >= maxIterations) break;
    const tName = typeof tool === 'string' ? tool : tool.name;
    const exec = toolExecutors[tName];
    if (typeof exec === 'function' && (lower.includes(tName.toLowerCase()) || tools.length === 1)) {
      const result = await exec({ prompt });
      trace.push({ step: iterations + 1, tool: tName, status: 'ok', result });
      iterations++;
    }
  }

  return {
    mode: 'ship_dark_dry_run',
    iterations,
    tool_calls: trace,
    answer: trace.length > 0
      ? `Completed ${trace.length} tool call(s) in Ship Dark mode for: ${String(prompt || '').slice(0, 140)}`
      : `Dry-run AI response for: ${String(prompt || '').slice(0, 140)}`,
  };
}
