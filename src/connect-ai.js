// G-24 (Dec 27, 2026): the copy-paste client configs for the public
// "Connect your AI" page (/connect-ai, src/routes/connect-ai.js). Pure string
// builders — origin in, config out — so the page, and the test, always agree
// on what a visitor copies. The key is a placeholder on purpose: keys are
// minted by the workspace owner in Settings > API & MCP (src/api/keys.js)
// and shown exactly once; a public page never carries a real one.
//
// The MCP surface is the remote Streamable HTTP server at POST /mcp
// (src/api/mcp.js), Bearer-key auth, the same key and rate limit as /api/v1.
// The fallback for AI clients with no MCP support (the Dec 27 DeepSeek
// thread) is a short brief the owner pastes into the chat: it points the
// model at the REST API with the same key, so the connection is real either
// way — scoped by the key, capped by its spend limit, revocable in one click.

export const KEY_PLACEHOLDER = 'PASTE_YOUR_RANKHUB_KEY';

const base = (origin) => String(origin || '').replace(/\/$/, '');

// The generic MCP JSON config — the shape Claude Desktop, Cursor and most
// MCP clients import verbatim.
export function mcpServerConfig(origin) {
  return JSON.stringify({
    mcpServers: {
      rankhub: {
        url: `${base(origin)}/mcp`,
        headers: { Authorization: `Bearer ${KEY_PLACEHOLDER}` },
      },
    },
  }, null, 2);
}

// Cherry Studio imports the same mcpServers JSON (Settings > MCP Servers >
// Import); it is mcpServerConfig above, kept as one source so the two page
// blocks can never drift.

// Cline's cline_mcp_settings.json: same remote-server entry, plus the fields
// Cline requires on every server (disabled, autoApprove).
export function clineConfig(origin) {
  return JSON.stringify({
    mcpServers: {
      rankhub: {
        url: `${base(origin)}/mcp`,
        headers: { Authorization: `Bearer ${KEY_PLACEHOLDER}` },
        disabled: false,
        autoApprove: [],
      },
    },
  }, null, 2);
}

// The paste-the-brief fallback for clients without MCP. Every endpoint named
// here exists on /api/v1 today (src/api/v1.js): /me, /projects, /catalog.
export function pasteBrief(origin) {
  const api = `${base(origin)}/api/v1`;
  return [
    'You are working in my business workspace in RankHub over its REST API.',
    '',
    `API base: ${api}`,
    `Every request carries this header: Authorization: Bearer ${KEY_PLACEHOLDER}`,
    '',
    'Start here, in order:',
    `1. GET ${api}/me — confirm who this key acts as and which workspace it sees.`,
    `2. GET ${api}/projects — the businesses (projects) this key may touch.`,
    `3. GET ${api}/catalog — the full tool catalog: every operation you can call, with its inputs.`,
    '',
    'Rules:',
    '- The key is scoped: if a call is refused, say so plainly — never invent a result.',
    '- Reads are free. Calls that spend money or change records say what they will do first; customer-facing sends and publishes wait for my approval.',
    '- Report what you did from the API responses, not from memory.',
  ].join('\n');
}
