// Claude prompt tracking. Under workspace caps the shared client reserves before
// sending and settles confirmed token usage, including any cache adjustments.
import { config, aiPrices } from '../config.js';
import { currentContext } from '../context.js';
import { meteredAnthropicCall } from './claude.js';

const URL = 'https://api.anthropic.com/v1/messages';

export function isConfigured() {
  return !!config.anthropicKey;
}

// ask({ prompt, system, maxTokens }) -> { text, model, inputTokens, outputTokens, stopReason }
export async function ask({ prompt, system, maxTokens = 1024, http = fetch } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('ANTHROPIC_API_KEY is not set'), { code: 'needs_credentials' });
  const body = { model: config.anthropicModel, max_tokens: maxTokens, system: system || undefined, messages: [{ role: 'user', content: prompt }] };
  let json, cost;
  if (config.aiWorkspaceCaps) {
    const ctx = currentContext();
    if (ctx.allowPaid !== true) throw Object.assign(new Error('An authorized paid action is required.'), { code: 'run_required' });
    if (!Number.isSafeInteger(Number(ctx.workspaceId)) || Number(ctx.workspaceId) <= 0) {
      throw Object.assign(new Error('An authorized workspace is required.'), { code: 'workspace_required' });
    }
    if (typeof prompt !== 'string' || (system != null && typeof system !== 'string')) throw new TypeError('Prompt tracking requires plain text.');
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1024) throw new RangeError('Invalid prompt tracking token limit.');
    const rates = aiPrices(body.model);
    json = await meteredAnthropicCall({
      body, endpoint: `ai/${body.model}/prompt-tracking`, estimatedInput: Buffer.byteLength(JSON.stringify(body), 'utf8') + 1024, fetch: http,
    });
    const { input_tokens: input, output_tokens: output } = json.usage;
    cost = Math.round(input * rates.input + output * rates.output) / 1e6;
  } else {
    const res = await http(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${json.error?.message || JSON.stringify(json).slice(0, 200)}`);
  }
  const text = (json.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return { text, model: json.model, inputTokens: json.usage?.input_tokens ?? null, outputTokens: json.usage?.output_tokens ?? null, stopReason: json.stop_reason, ...(cost == null ? {} : { cost }) };
}
