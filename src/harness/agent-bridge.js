// Harness Portable Agent Bridge & BYO-AI Connection Kit (flag HARNESS_BRIEF):
// Bridges OpenClaw (SOUL.md, IDENTITY.md, USER.md, MEMORY.md, HEARTBEAT.md, AGENTS.md,
// skills/*/SKILL.md) and Hermes Agent (~/.hermes/config.yaml + SOUL.md + MEMORY.md +
// cron + skills) into RankHub's governed business primitives — and exports back out
// cleanly without secrets, credentials, or raw customer records.
//
// Governance invariants:
//   1. Security Scanner first: every file is screened for embedded secrets / tokens
//      and dangerous shell / exfil patterns before any DB write or export emit.
//   2. Live Constitution is never overwritten by an import or API key: SOUL.md and
//      IDENTITY.md file a Tier-3 approval in harness_approvals (action apply-constitution)
//      and update the constitution only when the direct human owner confirms.
//   3. Skills (SKILL.md) file as Tier-3 SOP proposals (proposeSop), never published live
//      unreviewed; MEMORY.md lands in snapshot-versioned Working Memory; USER.md saves to
//      the caller's Seat Profile note; IDENTITY.md optionally creates an inert 'draft'
//      Agent Library package; AGENTS.md boot-loop hacks are reported as superseded by
//      harness_brief + the policy gateway.
import { q, one, getPool } from '../db.js';
import { config } from '../config.js';
import { getConstitution, saveConstitution } from './constitution.js';
import { queueApproval } from './policy.js';
import { listNotes, getNote, updateNote } from './memory.js';
import { seatsEnabled, getSeatProfile, saveSeatProfile } from './seats.js';
import { listSops, getSop, proposeSop, slugify } from './sops.js';
import { assembleBrief } from './brief.js';
import { verifyChain, writeEntry, worklogEnabled } from './worklog.js';
import { routinesInboxEnabled, preflightAllRoutines } from './routines-inbox.js';
import { createAgentLibraryStore, knownToolNames } from '../agents/library.js';

export const PORTABLE_AGENT_FORMAT = 'rankhub-portable-agent-v1';

const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/, 'an OpenAI/Stripe-shaped secret key'],
  [/AKIA[0-9A-Z]{16}/, 'an AWS access key'],
  [/ghp_[A-Za-z0-9]{20,}/, 'a GitHub personal access token'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/rhk_[A-Za-z0-9_-]{16,}/, 'a live RankHub bearer key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key block'],
  [/Bearer\s+(?!<YOUR_RANKHUB_API_KEY>)[A-Za-z0-9._~+/-]{16,}/, 'a raw bearer token'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, 'a JWT token'],
  [/(?:OPENAI|ANTHROPIC|STRIPE|RANKHUB|GITHUB|AWS|SLACK|API)[A-Z0-9_]*_(?:KEY|TOKEN|SECRET)\s*[:=]\s*["']?(?!<YOUR_)[A-Za-z0-9._-]{12,}/i, 'an inline API secret assignment'],
];

const DANGEROUS_SHELL_PATTERNS = [
  [/\b(?:curl|wget)\b[^\n|;]{0,200}\|\s*(?:sh|bash|zsh|python3?|node)\b/i, 'a remote pipe-to-shell command'],
  [/\brm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$|\*)/i, 'a destructive root filesystem delete command'],
  [/\b(?:nc|ncat|netcat)\s+[^\n]*-e\s+/i, 'a reverse-shell netcat command'],
  [/\beval\s*\(\s*atob\s*\(/i, 'an obfuscated eval(atob(...)) payload'],
  [/\bchmod\s+\+s\b/i, 'a setuid privilege escalation command'],
];

const ROUTINE_MATCHERS = [
  { key: 'unquoted_jobs', label: 'Unquoted jobs over 48h', cadence: 'daily', rx: /\b(unquoted|quote|estimate|48\s*h)/i },
  { key: 'stale_leads', label: 'Stale leads needing follow-up', cadence: 'daily', rx: /\b(stale\s+lead|untouched\s+lead|lead\s+follow[- ]?up|leads?\b)/i },
  { key: 'overdue_invoices', label: 'Overdue invoices', cadence: 'daily', rx: /\b(overdue|past[- ]?due|invoice|receivable)/i },
  { key: 'unscheduled_jobs', label: 'Approved jobs not yet scheduled', cadence: 'daily', rx: /\b(unscheduled|schedule\s+crew|dispatch\s+queue)/i },
  { key: 'weekly_digest', label: 'Weekly business digest', cadence: 'weekly', rx: /\b(weekly|monday|friday|digest)/i },
  { key: 'shift_review', label: 'End-of-shift SOP distillation review', cadence: 'daily', rx: /\b(shift[- ]?review|end[- ]?of[- ]?shift|sop\s+review|distil)/i },
];

const BOOT_HACK_RX = /\b(read\s+(?:SOUL|USER|MEMORY|IDENTITY|HEARTBEAT)\.md|every\s+session\s*:|before\s+(?:doing\s+anything|responding|replying))/i;

const err = (code, message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { code, statusCode, ...extra });

function cleanRelPath(rawPath) {
  const s = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  if (!s || s.includes('..') || s.length > 240) return null;
  return s;
}

export function normalizeBundleFiles(bundle = {}) {
  const out = {};
  if (!bundle || typeof bundle !== 'object') return out;

  if (Array.isArray(bundle.files)) {
    for (const entry of bundle.files) {
      const p = cleanRelPath(entry?.path || entry?.name);
      if (p && entry?.content != null) out[p] = String(entry.content);
    }
  } else if (bundle.files && typeof bundle.files === 'object') {
    for (const [k, v] of Object.entries(bundle.files)) {
      const p = cleanRelPath(k);
      if (p && v != null) out[p] = String(v);
    }
  }

  const namedMap = [
    ['soul_md', 'SOUL.md'],
    ['identity_md', 'IDENTITY.md'],
    ['user_md', 'USER.md'],
    ['memory_md', 'MEMORY.md'],
    ['heartbeat_md', 'HEARTBEAT.md'],
    ['agents_md', 'AGENTS.md'],
    ['hermes_config', 'hermes/config.yaml'],
  ];
  for (const [field, target] of namedMap) {
    if (bundle[field] != null && String(bundle[field]).trim() !== '') {
      out[target] = String(bundle[field]);
    }
  }

  if (Array.isArray(bundle.skills)) {
    for (const sk of bundle.skills) {
      if (!sk) continue;
      const slug = slugify(sk.slug || sk.name || 'skill');
      const content = sk.content ?? sk.body_md ?? '';
      if (String(content).trim()) out[`skills/${slug}/SKILL.md`] = String(content);
    }
  }
  if (bundle.skill_content && String(bundle.skill_content).trim()) {
    const slug = slugify(bundle.skill_slug || 'imported-skill');
    out[`skills/${slug}/SKILL.md`] = String(bundle.skill_content);
  }
  return out;
}

export function scanAgentBundle(bundle = {}) {
  const files = normalizeBundleFiles(bundle);
  const violations = [];
  for (const [filePath, content] of Object.entries(files)) {
    const text = String(content || '');
    if (text.length > 200000) {
      violations.push(`${filePath}: exceeds 200KB single-file portable agent limit`);
      continue;
    }
    for (const [rx, label] of SECRET_PATTERNS) {
      if (rx.test(text)) violations.push(`${filePath}: contains ${label} (secrets and credentials are refused)`);
    }
    for (const [rx, label] of DANGEROUS_SHELL_PATTERNS) {
      if (rx.test(text)) violations.push(`${filePath}: contains dangerous shell pattern (${label})`);
    }
  }
  return {
    ok: violations.length === 0,
    violations,
    scanned_files: Object.keys(files),
  };
}

export function parseSkillMarkdown(filePath, rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const pathMatch = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(String(filePath || ''));
  let frontTitle = '';
  let frontSlug = '';
  let frontDesc = '';
  let body = text;

  const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (fm) {
    const metaLines = fm[1].split('\n');
    body = fm[2];
    for (const line of metaLines) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const val = kv[2].trim().replace(/^["']|["']$/g, '');
      if (key === 'name' || key === 'title') frontTitle = val;
      else if (key === 'slug') frontSlug = val;
      else if (key === 'description') frontDesc = val;
    }
  }

  if (!frontTitle) {
    const h1 = /^#\s+(.+)$/m.exec(body);
    if (h1) frontTitle = h1[1].trim();
  }
  const slug = slugify(frontSlug || (pathMatch ? pathMatch[1] : '') || frontTitle || 'imported-sop');
  const title = (frontTitle || slug.replace(/-/g, ' ')).slice(0, 300);
  const cleanBody = body.trim() || `# ${title}\n\nImported skill procedure.`;
  const description = (frontDesc || cleanBody.split('\n').find((l) => l.trim() && !l.trim().startsWith('#')) || `Imported from ${filePath}`).slice(0, 2000);

  return {
    slug,
    title,
    description,
    body_md: cleanBody,
    path: filePath,
  };
}

function parseSoulAndIdentity(soulText = '', identityText = '') {
  let agentName = '';
  let agentRole = '';
  for (const raw of String(identityText || '').split('\n')) {
    const line = raw.trim();
    const nm = /^name\s*:\s*(.+)$/i.exec(line);
    const rl = /^role\s*:\s*(.+)$/i.exec(line);
    if (nm && !agentName) agentName = nm[1].trim().slice(0, 180);
    else if (rl && !agentRole) agentRole = rl[1].trim().slice(0, 300);
    else if (!agentName && /^#\s+(.+)$/.test(line)) agentName = line.replace(/^#\s+/, '').trim().slice(0, 180);
  }

  const voiceParts = [];
  const rules = [];
  let section = 'voice';
  for (const raw of String(soulText || '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#{1,3}\s+/.test(line)) {
      const heading = line.replace(/^#{1,3}\s+/, '').toLowerCase();
      if (/rule|boundary|never|constraint|policy|guardrail/.test(heading)) section = 'rules';
      else if (/voice|tone|style|persona|soul/.test(heading)) section = 'voice';
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line) || /^\d+\.\s+(.+)$/.exec(line);
    if (bullet && (section === 'rules' || /\b(never|always|must|do not|don't|only|before|confirm)\b/i.test(bullet[1]))) {
      rules.push(bullet[1].trim().slice(0, 500));
    } else if (section === 'rules') {
      rules.push(line.slice(0, 500));
    } else {
      voiceParts.push(bullet ? bullet[1].trim() : line);
    }
  }

  return {
    agentName,
    agentRole,
    voice: voiceParts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 1000),
    standing_rules: [...new Set(rules)].slice(0, 30),
  };
}

function matchStandingRoutines(heartbeatText = '', hermesConfigText = '') {
  const combined = `${heartbeatText || ''}\n${hermesConfigText || ''}`;
  if (!combined.trim()) return [];
  const found = [];
  for (const m of ROUTINE_MATCHERS) {
    if (m.rx.test(combined)) {
      found.push({ key: m.key, label: m.label, cadence: m.cadence });
    }
  }
  return found;
}

function extractBootHacks(agentsText = '') {
  const dropped = [];
  for (const raw of String(agentsText || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (BOOT_HACK_RX.test(line)) {
      dropped.push({
        line: line.slice(0, 240),
        superseded_by: 'harness_brief + deterministic policy gateway (brief_receipt enforces session boot automatically)',
      });
    }
  }
  return dropped.slice(0, 20);
}

export function parseAgentBundle(bundle = {}) {
  const files = normalizeBundleFiles(bundle);
  const scan = scanAgentBundle(bundle);

  const findFile = (nameRx) => {
    const hit = Object.keys(files).find((p) => nameRx.test(p));
    return hit ? files[hit] : '';
  };

  const soulMd = findFile(/(?:^|\/)SOUL\.md$/i);
  const identityMd = findFile(/(?:^|\/)IDENTITY\.md$/i);
  const userMd = findFile(/(?:^|\/)USER\.md$/i);
  const memoryMd = findFile(/(?:^|\/)MEMORY\.md$/i);
  const heartbeatMd = findFile(/(?:^|\/)HEARTBEAT\.md$/i);
  const agentsMd = findFile(/(?:^|\/)AGENTS\.md$/i);
  const hermesCfg = findFile(/(?:^|\/)(?:hermes\/)?config\.ya?ml$/i);

  const { agentName, agentRole, voice, standing_rules } = parseSoulAndIdentity(soulMd, identityMd);
  const seat_note = String(userMd || '').replace(/^#+\s+.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const memBody = String(memoryMd || '').trim().slice(0, 18000);
  const working_memory = memBody
    ? { title: agentName ? `${agentName} — Imported Working Memory` : 'Imported Portable Working Memory', body_md: memBody }
    : null;

  const sops = Object.entries(files)
    .filter(([p]) => /(?:^|\/)skills\/[^/]+\/SKILL\.md$/i.test(p) || /^SKILL\.md$/i.test(p))
    .map(([p, content]) => parseSkillMarkdown(p, content));

  const routines = matchStandingRoutines(heartbeatMd, hermesCfg);
  const dropped_boot_hacks = extractBootHacks(agentsMd);

  return {
    scan,
    files_detected: Object.keys(files),
    constitution_proposal: {
      voice,
      standing_rules,
      has_changes: Boolean(voice || standing_rules.length),
    },
    seat_note,
    working_memory,
    sops,
    routines,
    agent_draft: {
      name: agentName || (voice || sops.length ? 'Portable Business Agent' : ''),
      role: agentRole || 'Imported OpenClaw / Hermes Agent',
      sop_slugs: sops.map((s) => s.slug),
    },
    dropped_boot_hacks,
  };
}

export function buildClientConnectionKit({
  baseUrl = 'https://ops.example.com',
  projectId = 1,
  projectName = 'Project',
  roleSlug = null,
} = {}) {
  const cleanBase = String(baseUrl || 'https://ops.example.com').trim().replace(/\/+$/, '');
  const mcpUrl = `${cleanBase}/mcp`;
  const pid = Number(projectId) || 1;
  const cleanRole = roleSlug && /^[a-z0-9._-]+$/i.test(String(roleSlug)) ? String(roleSlug).toLowerCase() : null;
  const recommended_key_scopes = [
    'read',
    'run',
    'write',
    'toolkit:harness',
    'toolkit:crm',
    'toolkit:field',
    ...(cleanRole ? [`role:${cleanRole}`] : []),
  ];

  const hermesHttpYaml = [
    '# ~/.hermes/config.yaml — connect Hermes Agent directly to RankHub Harness',
    'mcp_servers:',
    '  rankhub:',
    `    url: "${mcpUrl}"`,
    '    headers:',
    '      Authorization: "Bearer <YOUR_RANKHUB_API_KEY>"',
    `# Session start: call harness_brief({ project: ${pid} }) before any write.`,
  ].join('\n');

  const hermesStdioYaml = [
    '# ~/.hermes/config.yaml — local stdio proxy option',
    'mcp_servers:',
    '  rankhub:',
    '    command: "node"',
    '    args: ["bin/rankhub-mcp.js"]',
    '    env:',
    `      RANKHUB_URL: "${cleanBase}"`,
    '      RANKHUB_API_KEY: "<YOUR_RANKHUB_API_KEY>"',
  ].join('\n');

  const openclawJson = JSON.stringify({
    mcpServers: {
      rankhub: {
        transport: 'streamable-http',
        url: mcpUrl,
        headers: {
          Authorization: 'Bearer <YOUR_RANKHUB_API_KEY>',
        },
      },
    },
  }, null, 2);

  const openclawStdioJson = JSON.stringify({
    mcpServers: {
      rankhub: {
        command: 'node',
        args: ['bin/rankhub-mcp.js'],
        env: {
          RANKHUB_URL: cleanBase,
          RANKHUB_API_KEY: '<YOUR_RANKHUB_API_KEY>',
        },
      },
    },
  }, null, 2);

  const claudeCodeHttp = `claude mcp add --transport http rankhub ${mcpUrl} --header "Authorization: Bearer <YOUR_RANKHUB_API_KEY>"`;
  const claudeCodeStdio = `RANKHUB_URL="${cleanBase}" RANKHUB_API_KEY="<YOUR_RANKHUB_API_KEY>" claude mcp add rankhub -- node bin/rankhub-mcp.js`;

  const codexToml = [
    '# ~/.codex/config.toml',
    '[mcp_servers.rankhub]',
    `url = "${mcpUrl}"`,
    'bearer_token_env_var = "RANKHUB_API_KEY"',
    `# Export RANKHUB_API_KEY="<YOUR_RANKHUB_API_KEY>" and start with harness_brief(project=${pid}).`,
  ].join('\n');

  return {
    project: { id: pid, name: String(projectName || `Project ${pid}`) },
    mcp_endpoint: mcpUrl,
    recommended_key_scopes,
    boot_protocol: [
      `1. Call harness_brief({ project: ${pid} }) at the start of every session to receive the live constitution, policy tiers, and brief_receipt.`,
      `2. Discover procedures progressively via harness_sop_list({ project: ${pid} }) and load bodies on demand via harness_sop_get.`,
      '3. Tier-3 actions return HTTP 202 (state: "queued") with an approval_id — never retry or bypass a queued owner decision.',
      '4. If an owner steps into a delegated run (HTTP 423 human_takeover_active), pause until hand-back.',
    ],
    clients: {
      hermes: { label: 'Hermes Agent', http_yaml: hermesHttpYaml, stdio_yaml: hermesStdioYaml },
      openclaw: { label: 'OpenClaw', mcp_json: openclawJson, stdio_json: openclawStdioJson },
      claude_code: { label: 'Claude Code', cli_http: claudeCodeHttp, cli_stdio: claudeCodeStdio },
      codex: { label: 'Codex CLI', config_toml: codexToml },
    },
  };
}

async function assertProject(workspaceId, projectId) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  if (!ws || !pid) throw err('not_found', 'Project not found in this workspace.', 404);
  const row = await one('SELECT id, name, domain FROM projects WHERE workspace_id = ? AND id = ?', [ws, pid]);
  if (!row) throw err('not_found', 'Project not found in this workspace.', 404);
  return { id: Number(row.id), name: row.name, domain: row.domain || null };
}

export async function previewAgentImport(workspaceId, projectId, bundle = {}) {
  const project = await assertProject(workspaceId, projectId);
  const parsed = parseAgentBundle(bundle);
  let routinePreflight = [];
  if (routinesInboxEnabled()) {
    const pf = await preflightAllRoutines(Number(workspaceId), project.id).catch(() => ({ routines: [] }));
    const all = Array.isArray(pf?.routines) ? pf.routines : [];
    const byKey = new Map(all.map((r) => [r.key, r]));
    const catalogAlias = {
      unquoted_jobs: 'bid-followup-cadence',
      stale_leads: 'inbox-triage',
      overdue_invoices: 'estimate-aging-chase',
      unscheduled_jobs: 'board-truth-audit',
      weekly_digest: 'board-cleanup-sweep',
      shift_review: 'harness-shift-review',
    };
    routinePreflight = parsed.routines.map((r) => {
      const hit = byKey.get(r.key) || byKey.get(catalogAlias[r.key]);
      const blockers = (hit?.checks || []).filter((c) => c.severity === 'blocked').map((c) => c.detail);
      return {
        ...r,
        catalog_key: hit?.key || catalogAlias[r.key] || r.key,
        ready: r.key === 'shift_review' ? Boolean(config.harness?.sops) : Boolean(hit?.ready),
        blockers: r.key === 'shift_review'
          ? (config.harness?.sops ? [] : ['Enable HARNESS_SOPS for shift review'])
          : blockers,
      };
    });
  } else {
    routinePreflight = parsed.routines.map((r) => ({ ...r, ready: r.key === 'shift_review' ? Boolean(config.harness?.sops) : false, blockers: [] }));
  }
  return {
    project,
    ...parsed,
    routines: routinePreflight,
  };
}

export async function applyAgentImport(workspaceId, projectId, bundle = {}, {
  userId = null,
  auth = null,
  createDraftPackage = true,
} = {}) {
  const ws = Number(workspaceId);
  const project = await assertProject(ws, projectId);
  const pid = project.id;
  const parsed = parseAgentBundle(bundle);
  if (!parsed.scan.ok) {
    throw err(
      'bundle_quarantined',
      `Agent bundle quarantined before write: ${parsed.scan.violations.join('; ')}`,
      422,
      { violations: parsed.scan.violations },
    );
  }

  const requester = {
    api_key_id: auth?.apiKeyId ?? null,
    user_id: userId ?? auth?.user?.id ?? null,
    kind: auth?.kind || (userId ? 'session' : null),
  };

  let constitution_approval_id = null;
  if (parsed.constitution_proposal.has_changes && config.harness?.policy) {
    const current = await getConstitution(ws, pid);
    const curRec = current.record || {};
    const mergedRules = [...new Set([...(curRec.standing_rules || []), ...parsed.constitution_proposal.standing_rules])].slice(0, 40);
    const proposedRecord = {
      ...curRec,
      voice: parsed.constitution_proposal.voice || curRec.voice || '',
      standing_rules: mergedRules,
    };
    const approval = await queueApproval(ws, {
      projectId: pid,
      tool: 'harness/agent-bridge',
      action: 'apply-constitution',
      entityRef: `agent-bridge:constitution:${pid}`,
      payload: {
        kind: 'tool',
        toolkit: 'harness',
        slug: 'agent-bridge',
        args: { project: pid, run: true, action: 'apply-constitution', params: { record: proposedRecord } },
      },
      requester,
      tier: 3,
      reason: 'Imported OpenClaw/Hermes SOUL.md proposes constitution voice and standing rules — requires owner confirmation',
      facts: [
        `Portable Agent Bridge import for ${project.name}`,
        ...(parsed.constitution_proposal.voice ? [`Proposed voice: ${parsed.constitution_proposal.voice.slice(0, 140)}`] : []),
        `Proposed standing rules: ${parsed.constitution_proposal.standing_rules.length} rule(s)`,
        'Live constitution is untouched until you approve',
      ],
    });
    constitution_approval_id = Number(approval.id);
  }

  const sop_approval_ids = [];
  if (config.harness?.sops && parsed.sops.length) {
    for (const sop of parsed.sops) {
      const approval = await proposeSop(ws, pid, sop, {
        requester,
        source: `portable agent bridge (${sop.path})`,
      });
      sop_approval_ids.push(Number(approval.id));
    }
  }

  let memory_note_id = null;
  if (config.harness?.worklog && parsed.working_memory?.body_md) {
    const note = await updateNote(ws, pid, {
      title: parsed.working_memory.title,
      body: parsed.working_memory.body_md,
      kind: 'working',
    });
    memory_note_id = note ? Number(note.id) : null;
  }

  let seat_updated = false;
  const targetSeatUser = Number(userId || auth?.user?.id || 0) || null;
  if (seatsEnabled() && targetSeatUser && parsed.seat_note && auth?.kind !== 'api-key') {
    await saveSeatProfile(ws, targetSeatUser, { note: parsed.seat_note }, { user_id: targetSeatUser, kind: 'session' });
    seat_updated = true;
  }

  let draft_package = null;
  if (config.agentLibrary && createDraftPackage && parsed.agent_draft.name) {
    const store = createAgentLibraryStore({ pool: getPool() });
    const catalog = knownToolNames();
    const defaultTools = ['harness_brief', 'harness_constitution', 'harness_sop_list', 'harness_sop_get', 'harness_worklog']
      .filter((t) => catalog.has(t));
    const created = await store.createPackage(
      { workspaceId: ws, userId: targetSeatUser },
      {
        name: parsed.agent_draft.name,
        kind: 'agent',
        role: parsed.agent_draft.role,
        brief: {
          job: `Imported portable agent role (${parsed.agent_draft.role}) operating under RankHub Harness governance.`,
          facts_rule: 'Call harness_brief first and ground every statement in RankHub project records; never invent customer facts.',
          anti_jobs: parsed.constitution_proposal.standing_rules.slice(0, 10),
          voice: (parsed.constitution_proposal.voice || '').slice(0, 500),
        },
        tool_allowlist: defaultTools,
        credential_scope: { mode: 'scoped', scopes: ['read', 'run'], note: 'Imported as inert draft; owner binds scoped key at hire time.' },
        done_conditions: {
          done_when: ['Requested outcome is verified in RankHub records and logged in the AI work log'],
          does_not_count: ['Unverified conversational claim with no RankHub record or queued approval'],
        },
        kill_criteria: ['Pause immediately on owner takeover, role budget exhaustion, or Tier-3 rejection'],
        sop_bindings: parsed.sops.map((s) => ({ ref: s.slug, reason: `Imported from ${s.path}` })),
      },
    );
    draft_package = { id: created.id, slug: created.slug, name: created.name, status: created.status };
  }

  const preview = await previewAgentImport(ws, pid, bundle);

  if (worklogEnabled()) {
    await writeEntry({
      workspaceId: ws,
      projectId: pid,
      tool: 'harness/agent-bridge',
      actor: requester,
      request: { files: parsed.files_detected },
      response: {
        constitution_approval_id,
        sop_approval_ids,
        memory_note_id,
        seat_updated,
        draft_package_id: draft_package?.id ?? null,
      },
      approver: { kind: 'policy', decision: 'governed_import' },
      resultState: { state: 'imported', sop_proposals: sop_approval_ids.length },
      state: 'written',
      summary: `Portable Agent Bridge imported ${parsed.files_detected.length} file(s) (${sop_approval_ids.length} SOP proposal(s), constitution queued=${Boolean(constitution_approval_id)})`,
      verified: {
        verified: ['portable agent bundle passed credential and dangerous-shell scan', 'durable changes routed to Tier 3 owner approval queue'],
        not_checked: ['queued constitution and SOP proposals remain unapplied until owner approval'],
      },
    });
  }

  return {
    state: 'imported',
    project,
    files_imported: parsed.files_detected,
    constitution_approval_id,
    sop_approval_ids,
    memory_note_id,
    seat_updated,
    draft_package,
    routines: preview.routines,
    dropped_boot_hacks: parsed.dropped_boot_hacks,
  };
}

export async function applyConstitutionFromBridge(workspaceId, projectId, record, { userId = null } = {}) {
  const project = await assertProject(workspaceId, projectId);
  return saveConstitution(Number(workspaceId), project.id, record, { userId });
}

export async function exportAgentBundle(workspaceId, projectId, { userId = null } = {}) {
  const ws = Number(workspaceId);
  const project = await assertProject(ws, projectId);
  const pid = project.id;

  const { record: c } = await getConstitution(ws, pid);
  const biz = c.business || {};
  const soulLines = [
    `# ${biz.name || project.name} — Business Soul & Operating Rules`,
    '',
    '## Business Identity',
    `- Business: ${biz.name || project.name}`,
    ...(biz.domain ? [`- Domain: ${biz.domain}`] : []),
    ...(biz.phone ? [`- Phone: ${biz.phone}`] : []),
    ...(c.hours ? [`- Hours: ${c.hours}`] : []),
    ...(Array.isArray(c.services) && c.services.length ? [`- Services: ${c.services.join(', ')}`] : []),
    ...(Array.isArray(c.service_areas?.cities) && c.service_areas.cities.length ? [`- Service Areas: ${c.service_areas.cities.join(', ')}`] : []),
    '',
    '## Voice',
    c.voice || 'Clear, honest, neighbourly business communication.',
    '',
    '## Rules',
    ...((c.standing_rules && c.standing_rules.length)
      ? c.standing_rules.map((r) => `- ${r}`)
      : ['- Ground every customer fact in RankHub records; never invent prices or schedules.']),
    '',
  ];

  const seat = seatsEnabled() && userId ? await getSeatProfile(ws, userId) : null;
  const userLines = [
    '# Operator Preferences (RankHub Seat Profile)',
    '',
    seat?.note || 'Present concise, decision-ready updates with verified facts and clear blockers.',
    '',
  ];

  const notes = config.harness?.worklog ? await listNotes(ws, pid) : [];
  const fullNotes = [];
  for (const n of notes.slice(0, 5)) {
    const full = await getNote(ws, pid, n.id);
    if (full) fullNotes.push(`## ${full.title}\n\n${full.body_md}`);
  }
  const memoryLines = [
    `# Working Memory — ${project.name}`,
    '',
    ...(fullNotes.length ? fullNotes : ['No active episodic working notes recorded yet.']),
    '',
  ];

  const pfOut = routinesInboxEnabled() ? await preflightAllRoutines(ws, pid).catch(() => ({ routines: [] })) : { routines: [] };
  const preflight = Array.isArray(pfOut?.routines) ? pfOut.routines : [];
  const heartbeatLines = [
    `# Standing Routines — ${project.name}`,
    '',
    ...(preflight.length
      ? preflight.map((r) => {
          const blockers = (r.checks || []).filter((c) => c.severity === 'blocked').map((c) => c.detail);
          return `- [${r.cadence}] ${r.key}: ${r.name || r.key} (${r.ready ? 'ready' : 'blocked: ' + blockers.join('; ')})`;
        })
      : ROUTINE_MATCHERS.map((r) => `- [${r.cadence}] ${r.key}: ${r.label}`)),
    '',
  ];

  const files = {
    'SOUL.md': soulLines.join('\n'),
    'USER.md': userLines.join('\n'),
    'MEMORY.md': memoryLines.join('\n'),
    'HEARTBEAT.md': heartbeatLines.join('\n'),
  };

  if (config.harness?.sops) {
    const sops = await listSops(ws, pid);
    for (const meta of sops.slice(0, 30)) {
      const loaded = await getSop(ws, pid, meta.slug).catch(() => null);
      const sop = loaded?.sop;
      if (!sop) continue;
      files[`skills/${sop.slug}/SKILL.md`] = [
        '---',
        `name: ${String(sop.title || sop.slug).replace(/\n/g, ' ')}`,
        `slug: ${sop.slug}`,
        `description: ${String(sop.description || '').replace(/\n/g, ' ')}`,
        '---',
        '',
        String(sop.body_md || '').trim(),
        '',
      ].join('\n');
    }
  }

  const outboundScan = scanAgentBundle({ files });
  if (!outboundScan.ok) {
    throw err('export_secret_blocked', `Export blocked by credential scanner: ${outboundScan.violations.join('; ')}`, 422);
  }

  return {
    format: PORTABLE_AGENT_FORMAT,
    exported_at: new Date().toISOString(),
    project,
    files,
  };
}

export async function verifyClientReadiness(workspaceId, projectId, { auth = null } = {}) {
  const ws = Number(workspaceId);
  const project = await assertProject(ws, projectId);
  const pid = project.id;

  let briefOk = false;
  if (config.harness?.brief) {
    const b = await assembleBrief({ workspaceId: ws, projectId: pid, auth: auth || {} }).catch(() => null);
    briefOk = Boolean(b?.constitution);
  }
  const constInfo = await getConstitution(ws, pid).catch(() => null);
  const chain = config.harness?.worklog ? await verifyChain(ws).catch(() => ({ ok: false })) : { ok: false };
  const keyRow = await one('SELECT COUNT(*) AS n FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL', [ws]).catch(() => ({ n: 0 }));
  const sops = config.harness?.sops ? await listSops(ws, pid).catch(() => []) : [];
  const pf = routinesInboxEnabled() ? await preflightAllRoutines(ws, pid).catch(() => ({ routines: [] })) : { routines: [] };
  const routines = Array.isArray(pf?.routines) ? pf.routines : [];

  const checks = {
    brief: briefOk,
    constitution: Boolean(constInfo?.record),
    constitution_source: constInfo?.source || 'none',
    policy_gateway: Boolean(config.harness?.policy),
    worklog_chain_valid: Boolean(chain?.ok),
    scoped_keys_count: Number(keyRow?.n || 0),
    sops_count: sops.length,
    routines_ready_count: routines.filter((r) => r.ready).length,
    routines_total_count: routines.length,
  };

  return {
    ready: Boolean(checks.brief && checks.policy_gateway && checks.worklog_chain_valid),
    project,
    checks,
  };
}
