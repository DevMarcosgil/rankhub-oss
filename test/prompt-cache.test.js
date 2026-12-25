// Prompt caching on the Anthropic lane (2026-11-26). Pure: no database, injected fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { config, aiCacheRates } from '../src/config.js';
import { withPromptCache, billableInputTokens, meteredAnthropicCall } from '../src/integrations/claude.js';

const EPHEMERAL = { type: 'ephemeral' };
const LONG = 'Stable instructions. '.repeat(120); // 2,520 bytes: over the 512-token floor for claude-sonnet-5-5
const body = (over = {}) => ({ model: 'claude-sonnet-5-5', max_tokens: 100, system: LONG, messages: [{ role: 'user', content: 'hi' }], ...over });

test('cache rates: read multiplier and minimum prompt length per model; unknown models get the dearest read rate', () => {
  assert.deepEqual(aiCacheRates('claude-sonnet-5-5'), { read: 0.05, write: 1.25, write1h: 2, minTokens: 512 });
  assert.deepEqual(aiCacheRates('claude-sonnet-5'), { read: 0.1, write: 1.25, write1h: 2, minTokens: 1024 });
  assert.deepEqual(aiCacheRates('claude-fable-5-1'), { read: 0.025, write: 1.25, write1h: 2, minTokens: 512 });
  assert.deepEqual(aiCacheRates('some-future-model'), { read: 0.1, write: 1.25, write1h: 2, minTokens: 1024 });
});

test('single turn: the breakpoint sits on the system prompt, never on the user message that changes every call', () => {
  const out = withPromptCache(body());
  assert.deepEqual(out.system, [{ type: 'text', text: LONG, cache_control: EPHEMERAL }]);
  assert.equal(out.cache_control, undefined);
  assert.deepEqual(out.messages, [{ role: 'user', content: 'hi' }]);
});

test('a system prompt under the model minimum is sent unchanged: marking it could not cache anything', () => {
  const out = withPromptCache(body({ system: 'Sys' }));
  assert.equal(out.system, 'Sys');
  assert.equal(out.cache_control, undefined);
});

test('a continued conversation also gets the moving breakpoint, so each tool round reads the rounds before it', () => {
  const messages = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'q2' }];
  const out = withPromptCache(body({ messages }));
  assert.deepEqual(out.cache_control, EPHEMERAL);
  assert.deepEqual(out.system[0].cache_control, EPHEMERAL);
  assert.deepEqual(out.messages, messages);
});

test('the caller body is never mutated, and a body that already places its own breakpoints is left alone', () => {
  const original = body();
  const frozen = JSON.stringify(original);
  withPromptCache(original);
  assert.equal(JSON.stringify(original), frozen);
  const own = body({ system: [{ type: 'text', text: LONG, cache_control: { type: 'ephemeral', ttl: '1h' } }] });
  assert.deepEqual(withPromptCache(own), own);
});

test('billable input: cache writes cost 1.25x (2x for one hour), reads cost the model fraction, rounded up', () => {
  assert.equal(billableInputTokens({ input_tokens: 12 }, 'claude-sonnet-5-5'), 12);
  assert.equal(billableInputTokens({ input_tokens: 50, cache_read_input_tokens: 1000 }, 'claude-sonnet-5-5'), 100);
  assert.equal(billableInputTokens({ input_tokens: 50, cache_read_input_tokens: 1000 }, 'claude-sonnet-5'), 150);
  assert.equal(billableInputTokens({ input_tokens: 50, cache_creation_input_tokens: 1000 }, 'claude-sonnet-5-5'), 1300);
  assert.equal(billableInputTokens({ input_tokens: 0, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } }, 'claude-sonnet-5-5'), 525);
  assert.equal(billableInputTokens({ input_tokens: 1, cache_read_input_tokens: 1 }, 'claude-sonnet-5-5'), 2);
  assert.equal(billableInputTokens({}, 'claude-sonnet-5-5'), null);
});

test('the metered call sends the breakpoints and reports input as billable tokens, keeping the raw counts beside it', async () => {
  const savedKey = config.anthropicKey;
  config.anthropicKey = 'k';
  try {
    let sent = null;
    const fetch = async (url, init) => {
      sent = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 50, output_tokens: 7, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } }) };
    };
    const json = await meteredAnthropicCall({ body: body(), endpoint: 'ai/test', estimatedInput: 100, fetch });
    assert.deepEqual(sent.system[0].cache_control, EPHEMERAL);
    assert.equal(json.usage.input_tokens, 100);
    assert.equal(json.usage.uncached_input_tokens, 50);
    assert.equal(json.usage.cache_read_input_tokens, 1000);
    assert.equal(json.usage.output_tokens, 7);
  } finally { config.anthropicKey = savedKey; }
});

test('completeWithTools: toolChoice "none" turns tools off for one request while the tools list stays in the body', async () => {
  const { completeWithTools } = await import('../src/integrations/claude.js');
  const savedKey = config.anthropicKey;
  config.anthropicKey = 'k';
  try {
    let sent = null;
    const fetch = async (url, init) => { sent = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 5, output_tokens: 2 } }) }; };
    const tools = [{ name: 'lookup', description: 'Look something up.', input_schema: { type: 'object', properties: {} } }];
    await completeWithTools({ system: 'Sys', messages: [{ role: 'user', content: 'hi' }], tools, toolChoice: 'none', fetch });
    assert.deepEqual(sent.tools, tools);
    assert.deepEqual(sent.tool_choice, { type: 'none' });
    await completeWithTools({ system: 'Sys', messages: [{ role: 'user', content: 'hi' }], tools, fetch });
    assert.equal(sent.tool_choice, undefined);
  } finally { config.anthropicKey = savedKey; }
});
