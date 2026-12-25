// Multi-turn Messages API client for the photo AI lane (vision + tool use). src/integrations/claude.js only
// does single-turn text, so this wraps the same API with the same guards and the same spend ledger
// (reserveSpend -> settleSpend / markSpendUncertain). Raw fetch, no SDK. `fetch` is injectable for tests.
//   client.messages({ system, messages, tools, outputSchema, maxTokens }) -> { content, text, usage: {input, output}, model, stopReason }
//   outputSchema (a JSON schema) asks for structured output: the reply text is then one JSON object that matches it. Current models
//   (claude-sonnet-5-5 and later) reject a forced tool_choice with a 400, so this is the way to get JSON back.
import { BRAND_RULES, ClaudeError, isConfigured, meteredAnthropicCall, needsClaude } from '../integrations/claude.js';
import { config } from '../config.js';

// r9 pr104: no hard pin. config.photoAiModel = PHOTO_AI_MODEL env, else ANTHROPIC_MODEL, else claude-sonnet-5-5.
export const PHOTO_AI_MODEL = config.photoAiModel;
export const IMAGE_TOKENS = 1600; // conservative per-thumbnail input estimate (thumbs are <= 150 KB, ~1.5k tokens)

export const NEEDS_CODES = new Set(['needs_credentials', 'pricing_required', 'run_required', 'workspace_required']);

// Turns a "cannot run yet" ClaudeError into the honest needs state every Claude-backed tool uses.
export function asNeeds(error) {
  if (!error || !NEEDS_CODES.has(error.code)) return null;
  return { state: 'needs', code: error.code, message: error.message, needs: error.code === 'needs_credentials' ? needsClaude()
    : error.code === 'pricing_required' ? { what: 'Model prices', envVar: 'AI_INPUT_USD_PER_MILLION, AI_OUTPUT_USD_PER_MILLION', how: 'This model has no built-in price (src/config.js AI_DEFAULT_PRICES covers claude-sonnet-5-5, claude-sonnet-5 and claude-fable-5-1). Set the current per-million-token input and output prices in the environment and restart. AI spend is metered in dollars, so calls stay off until both are known.' }
      : { what: 'An explicit Run action from a signed-in workspace member', envVar: '', how: error.message } };
}

export function createClient({ fetch: fetchImpl = globalThis.fetch, timeoutMs = 90000, model = PHOTO_AI_MODEL } = {}) {
  return {
    model,
    timeoutMs,
    async messages({ system = '', messages, tools, outputSchema, maxTokens = 2000 }) {
      if (!isConfigured()) throw new ClaudeError('Claude is not configured (ANTHROPIC_API_KEY).', { code: 'needs_credentials' });
      if (!Array.isArray(messages) || !messages.length) throw new ClaudeError('Empty prompt.');
      if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32000) throw new ClaudeError('Output limit must be between 1 and 32,000 tokens.');
      const body = { model, max_tokens: maxTokens, system: `${system}\n\n${BRAND_RULES}`.trim(), messages };
      if (tools?.length) body.tools = tools;
      if (outputSchema) body.output_config = { format: { type: 'json_schema', schema: outputSchema } };
      if (Buffer.byteLength(JSON.stringify(body, (k, v) => (v && v.type === 'base64' ? 'img' : v)), 'utf8') > 1000000) throw new ClaudeError('Prompt exceeds the one-megabyte limit.');
      let images = 0;
      const textOnly = JSON.stringify(body, (k, v) => { if (v && v.type === 'base64') { images++; return 'img'; } return v; });
      const json = await meteredAnthropicCall({ body, endpoint: `ai/${model}/photos`, estimatedInput: Buffer.byteLength(textOnly, 'utf8') + images * IMAGE_TOKENS + 1024, timeoutMs, fetch: fetchImpl });
      // The refusal was billed (the ledger settled it above): hand the usage to the caller so it can count the cost.
      if (json.stop_reason === 'refusal') throw new ClaudeError('Claude declined this request.', { code: 'refusal', usage: { input: json.usage?.input_tokens ?? null, output: json.usage?.output_tokens ?? null }, model: json.model || model });
      const content = json.content || [];
      return { content, text: content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
        usage: { input: json.usage?.input_tokens ?? null, output: json.usage?.output_tokens ?? null }, model: json.model || model, stopReason: json.stop_reason || null };
    },
  };
}
