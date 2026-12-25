// Harness Wave 8a — the custom-tool executor (spec §3.10 / Wave 8 brief §8.2):
// the ONLY place a custom tool is invoked, called from the single dispatch once
// runTool has resolved the workspace's active definition. No customer code runs
// here — the customer hosts it; this module POSTs the validated args in a signed
// envelope to the definition's https endpoint and shapes the capped JSON result.
//
// Egress is the whole sandbox for v1, and it is governed:
//   - the target host is pinned by the approved definition; redirects are never
//     followed (a redirect to any host — listed or not — is refused);
//   - private / loopback / link-local / metadata addresses are refused at call
//     time too (endpointHostProblem + a resolve-and-recheck in the default
//     transport, so a definition planted around validation, or a name that
//     rebinds, still cannot dial inside);
//   - timeouts (connect/total, per-tool within a 30s ceiling) and a 256KB
//     response cap; non-2xx, timeouts and invalid bodies return a shaped error
//     state and are recorded — never a stack trace, never silently swallowed.
// The endpoint's credential is a secret REFERENCE in the definition, resolved
// from the sealed store at call time and sent as a header; it never enters the
// envelope body, the work log, or an error message (errors are secret-scrubbed
// before they are recorded or returned).
import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import { reserveSpend, settleSpend, markSpendUncertain, releaseSpend } from '../budgets.js';
import { roleBudgetState } from './policy.js';
import { endpointHostProblem, ipIsPrivate, resolveSecretValue, recordOutcome, resolveActiveTool, autoPauseIfFailing, getVersionRow } from './custom-tools.js';
import { runSandboxedCode, CODE_LOG_MAX_CHARS } from './code-sandbox.js';

export const RESPONSE_CAP_BYTES = 256 * 1024;
export const DEFAULT_TIMEOUT_MS = 10000;
export const MAX_TIMEOUT_MS = 30000;

const fail = (code, message) => Object.assign(new Error(message), { code });

// ------------------------------------------------------------- transport seam
// DNS is checked once. TLS verifies the original hostname, but the socket
// can only use the checked address. No proxy, redirect or pooled connection.
export async function pinnedTransport({url,method,headers,body,signal,beforeSend},
  {lookup = dns.promises.lookup, request = https.request} = {}) {
  assertTargetAllowed(url);
  const u = new URL(url);
  const answers = await lookup(u.hostname,{all:true}).catch(() => []);
  if (!answers.length) throw fail('endpoint_unreachable','Endpoint DNS lookup failed.');
  if (answers.some(a => ipIsPrivate(a.address))) throw fail('ssrf_refused','Private DNS answer refused.');
  const pin = answers.find(a => a.family === 4) || answers[0];
  signal.throwIfAborted();
  await beforeSend();
  signal.throwIfAborted();
  return new Promise((resolve,reject) => {
    const req = request(u,{
      method,headers,signal,agent:false,autoSelectFamily:false,family:pin.family,rejectUnauthorized:true,
      lookup(host,opts,cb) {
        if (host !== u.hostname) return cb(fail('ssrf_refused','Unexpected destination.'));
        if (opts.all) return cb(null,[pin]);
        cb(null,pin.address,pin.family);
      },
    },res => {
      const buffers = [];
      let bytes = 0;
      res.on('error',reject);
      res.on('aborted',() => reject(fail('endpoint_unreachable','Response interrupted.')));
      res.on('data',chunk => {
        bytes += chunk.length;
        if (bytes > RESPONSE_CAP_BYTES) {
          reject(fail('endpoint_response_too_large','Response too large.'));
          res.destroy();
        } else buffers.push(chunk);
      });
      res.on('end',() => resolve({status:res.statusCode,body:Buffer.concat(buffers).toString('utf8')}));
    });
    req.on('error',reject);
    req.end(body);
  });
}
let transport = pinnedTransport;
export function __setTransport(fn) {
  transport = fn ? async input => { await input.beforeSend(); input.signal.throwIfAborted(); return fn(input); } : pinnedTransport;
}

// Call-time SSRF floor (literal checks; resolution is the default transport's job).
export function assertTargetAllowed(url) {
  const problem = endpointHostProblem(url);
  if (problem) throw fail('ssrf_refused', problem);
}

// ------------------------------------------------------------- input shaping
// A small JSON-Schema check (the shapes definitions actually use: type, required,
// properties, items, enum) — dispatch validates before the executor spends an
// egress call, the same discipline as native input shaping.
export function validateArgs(schema, args) {
  const errors = [];
  const check = (s, v, path) => {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s.enum) && !s.enum.includes(v)) { errors.push(`${path} must be one of ${s.enum.join(', ')}`); return; }
    const type = s.type;
    if (!type) return;
    const types = Array.isArray(type) ? type : [type];
    const okType = (t) => t === 'string' ? typeof v === 'string'
      : t === 'number' ? typeof v === 'number' && Number.isFinite(v)
      : t === 'integer' ? Number.isInteger(v)
      : t === 'boolean' ? typeof v === 'boolean'
      : t === 'array' ? Array.isArray(v)
      : t === 'object' ? v != null && typeof v === 'object' && !Array.isArray(v)
      : t === 'null' ? v === null : true;
    if (!types.some(okType)) { errors.push(`${path} must be ${types.join(' or ')}`); return; }
    if (types.includes('object') && v && typeof v === 'object') {
      for (const req of s.required || []) if (!Object.hasOwn(v,req)) errors.push(`${path}.${req} is required`);
      if (Object.keys(v).some(k => !Object.hasOwn(s.properties || {}, k))) errors.push('Arguments contain undeclared fields.');
      for (const [k, sub] of Object.entries(s.properties || {})) if (Object.hasOwn(v,k)) check(sub, v[k], `${path}.${k}`);
    }
    if (types.includes('array') && Array.isArray(v) && s.items) v.forEach((item, i) => check(s.items, item, `${path}[${i}]`));
  };
  check(schema, args ?? {}, 'args');
  return errors;
}

function signingKey(workspaceId,slug) {
  const seed = process.env.HARNESS_SIGNING_KEY;
  if (!seed) throw fail('signing_unavailable','Missing signing key.');
  return crypto.createHmac('sha256',seed).update('custom/v1/'+workspaceId+'/'+slug).digest();
}

// Invoke one active custom tool. Returns the view model dispatch answers with:
// { state:'ok', result, custom_tool:{...}, source:{...} } or an error shape with
// statusCode — the outcome is recorded either way (usage + health).
export async function executeCustomTool({ workspaceId, projectId = null, slug, args = {}, actor = {}, expected, active }) {
  const resolved = await resolveActiveTool(workspaceId, slug);
  if (!resolved) return { title: `custom/${slug}`, state: 'empty', statusCode: 404, message: `No active custom tool custom/${slug} in this workspace.` };
  const { tool, version } = resolved;
  if (version.id !== expected?.id || version.content_hash !== expected?.content_hash) return {state:'error',statusCode:409,code:'approval_changed'};
  const attribution = {
    custom_tool_id: tool.id, slug: tool.slug, version_num: version.version_num, kind: version.kind,
    author_user_id: version.created_by_user_id ?? null, author_key_id:version.created_by_api_key_id ?? null,
    content_hash: version.content_hash,
  };
  const done = async (vm) => { await recordOutcome(workspaceId, tool.id, { ok: vm.state === 'ok', error: vm.state === 'ok' ? '' : vm.code }).catch(() => {}); return vm; };

  if (Buffer.byteLength(JSON.stringify(args)) > 64 * 1024) return done({state:'error',statusCode:413,code:'invalid_args'});
  const schemaErrors = validateArgs(version.input_schema, args);
  if (schemaErrors.length) {
    return done({ title: tool.title, state: 'error', statusCode: 422, code: 'invalid_args', message: `custom/${slug} arguments do not match its input schema: ${schemaErrors.join('; ')}`, custom_tool: attribution });
  }

  // Wave 8b code kind: no endpoint, no egress — the approved source runs in
  // the sandboxed child process (code-sandbox.js). The strict runtime
  // control re-check (active) still runs first, so a pause/kill landing
  // between approval and execution bites here exactly as it does pre-send.
  if (version.kind === 'code') {
    if (active) await active();
    const secrets = {};
    const secretValues = [];
    let missing = null;
    for (const ref of version.code?.secret_refs || []) {
      const v = await resolveSecretValue(workspaceId, ref);
      if (v == null) { missing = ref; break; }
      secrets[ref] = v;
      secretValues.push(v);
    }
    if (missing) return done({ title: tool.title, state: 'error', statusCode: 502, code: 'secret_not_found', message: `custom/${slug}: the code's secret reference '${missing}' has no sealed value in this workspace — set it before calling`, custom_tool: attribution });
    const scrubMany = (text) => { let t = String(text ?? ''); for (const secret of secretValues) if (secret) t = t.split(secret).join('[redacted]'); return t; };
    const run = await runSandboxedCode({ code: String(version.code?.source || ''), input: args ?? {}, secrets, timeoutMs: version.timeout_ms ?? null });
    const logs = (run.logs || []).map((l) => scrubMany(l)).join('\n').slice(0, CODE_LOG_MAX_CHARS).split('\n').filter((l) => l !== '');
    const runAttribution = { ...attribution, duration_ms: run.duration_ms, logs };
    let vm;
    if (!run.ok) {
      vm = await done({ title: tool.title, state: 'error', statusCode: 502, code: run.code || 'code_error', message: `custom/${slug}: ${scrubMany(run.error || 'the code failed').slice(0, 300)}`, logs, custom_tool: runAttribution });
    } else {
      let result = run.value;
      if (secretValues.length) {
        const text = scrubMany(JSON.stringify(result ?? null));
        try { result = JSON.parse(text); } catch { result = text; }
      }
      vm = await done({ title: tool.title, state: 'ok', result, logs, custom_tool: runAttribution, source: { name: 'custom code (sandboxed)', cost: 0, cached: false } });
    }
    // After the outcome is recorded (done() awaited): five consecutive
    // failures pause the tool (Wave 8b's incident brake).
    await autoPauseIfFailing(workspaceId, tool.id).catch(() => {});
    return vm;
  }

  const endpoint = version.endpoint || {};
  let secret = null, reservation = null, started = false;
  const cost = endpoint.cost_usd;
  const beforeSend = async () => {
    const current = await resolveActiveTool(workspaceId,slug);
    if (current?.version.id !== version.id || current.version.content_hash !== version.content_hash) throw fail('approval_changed','Tool changed.');
    if (actor.role_id) {
      const budget = await roleBudgetState(workspaceId,actor.role_id);
      if (budget.state === 'exhausted' || budget.cap_usd_month != null && budget.month_cost_usd + cost > budget.cap_usd_month) {
        throw fail('role_budget_exhausted','Role budget exhausted.');
      }
    }
    await active();
    started = true;
  };
  try {
    assertTargetAllowed(endpoint.url);
    if (endpoint.auth?.secret_ref) {
      secret = await resolveSecretValue(workspaceId, endpoint.auth.secret_ref);
      if (!secret) throw fail('secret_not_found', `the endpoint's secret reference '${endpoint.auth.secret_ref}' has no sealed value in this workspace — set it before calling`);
    }
    const envelope = {
      tool: `custom/${slug}`, version: version.version_num, content_hash: version.content_hash,
      workspace_id: Number(workspaceId), project_id: projectId ?? null,
      actor: { user_id: actor.user_id ?? null, api_key_id: actor.api_key_id ?? null, role_id: actor.role_id ?? null },
      args: args ?? {}, issued_at: new Date().toISOString(),
    };
    const bodyText = JSON.stringify(envelope);
    const signature = crypto.createHmac('sha256', signingKey(workspaceId,slug)).update(bodyText).digest('hex');
    const headers = {
      'content-type': 'application/json',
      'x-rankhub-tool': `custom/${slug}`,
      'x-rankhub-version': String(version.version_num),
      'x-rankhub-signature': signature,
      'x-rankhub-issued-at': envelope.issued_at,
    };
    if (secret) {
      if (endpoint.auth.type === 'header') headers[String(endpoint.auth.header || 'X-Api-Key').toLowerCase()] = secret;
      else headers.authorization = `Bearer ${secret}`;
    }
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(10, Number(version.timeout_ms || endpoint.timeout_ms || DEFAULT_TIMEOUT_MS)));
    // The deadline is enforced here, around whatever transport is bound — the
    // default transport also aborts its socket, but the cap is the executor's
    // promise, not the transport's.
    // Only the owner-approved fixed price can affect RankHub's meter. A
    // remote JSON response has no authority to set or waive the charge.
    if (cost > 0) reservation = await reserveSpend({workspaceId,provider:'custom-tools',
      endpoint:'custom/'+slug,estimateUsd:cost,apiKeyId:actor.api_key_id});
    const controller = new AbortController();
    let timer = null;
    const res = await Promise.race([
      transport({ url: endpoint.url, method: endpoint.method || 'POST', headers, body: bodyText, timeoutMs,signal:controller.signal,beforeSend }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(fail('endpoint_timeout', `endpoint did not answer within ${timeoutMs}ms`)), timeoutMs); }),
    ]).finally(() => { if (timer) clearTimeout(timer); controller.abort(); });
    if (res.status >= 300 && res.status < 400) {
      throw fail('endpoint_redirect_refused', `endpoint answered ${res.status} redirect — redirects are never followed (the target host is pinned by the approved definition)`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw fail('endpoint_error', `endpoint answered HTTP ${res.status}`);
    }
    const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '');
    if (Buffer.byteLength(text) > RESPONSE_CAP_BYTES) throw fail('endpoint_response_too_large', `endpoint response exceeded the ${RESPONSE_CAP_BYTES} byte cap`);
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw fail('endpoint_invalid_response', 'endpoint response was not valid JSON'); }
    if (!parsed || typeof parsed !== 'object') throw fail('endpoint_invalid_response', 'endpoint response was not a JSON object');
    // Block literal and common encoded echoes, even after JSON unescaping.
    if (secret && [secret,encodeURIComponent(secret),Buffer.from(secret).toString('base64'),Buffer.from(secret).toString('base64url')]
      .some(value => JSON.stringify(parsed).includes(JSON.stringify(value).slice(1,-1)))) throw fail('endpoint_invalid_response','Credential echo refused.');
    if (reservation) await settleSpend(reservation.id,{actualUsd:cost});
    return done({
      title: tool.title, state: 'ok',
      result: parsed.result ?? parsed,
      custom_tool: attribution,
      source: { name: `custom endpoint (${new URL(endpoint.url).hostname})`, cost: Number.isFinite(cost) && cost > 0 ? cost : 0, cached: false },
    });
  } catch (e) {
    if (reservation) {
      if (started) await markSpendUncertain(reservation.id);
      else await releaseSpend(reservation.id,{reason:'Custom call stopped before send'});
    }
    if (e.code === 'harness_paused') throw e;
    const code = ['endpoint_unreachable','endpoint_timeout','endpoint_invalid_response','endpoint_response_too_large',
      'endpoint_redirect_refused','ssrf_refused','secret_not_found','approval_changed','cap_reached','global_cap_reached',
      'role_budget_exhausted','signing_unavailable'].includes(e.code) ? e.code : 'endpoint_error';
    const statusCode = code === 'ssrf_refused' ? 422 : code === 'approval_changed' ? 409 :
      ['cap_reached','global_cap_reached','role_budget_exhausted'].includes(code) ? 403 : 502;
    return done({
      title: tool.title, state: 'error', statusCode,
      code, message: 'Endpoint request failed ('+code+').', custom_tool: attribution,
      ...(started ? {error:'outcome_uncertain',source:{name:'custom endpoint',cost,cached:false}} : {}),
    });
  }
}

// ------------------------------------------------- Phase 6.2: draft test-runs
// executeDraftTestRun is the pre-gate twin of executeCustomTool, and the
// differences are the whole point — it deliberately does NOT:
//   - resolve an ACTIVE tool (the caller hands it a DRAFT tool+version row;
//     approved bytes are never executed here),
//   - reserve or settle spend (a test-run meters at zero external effect in
//     RankHub's books even when the draft's endpoint declares a price),
//   - record usage or health outcomes (a draft has no production record to
//     keep; the run's only trace is the harness_custom_tool_test_runs row
//     the caller writes from this outcome),
//   - follow redirects or dial anywhere but the definition's pinned host
//     (the same pinned transport + SSRF floor as production calls).
// What it keeps, unchanged: fixture validation against the version's input
// schema, the sealed-secret resolution + output scrubbing for code drafts,
// the signed envelope (marked test_run: true so a receiving endpoint can
// tell), the timeout/response caps, and a beforeSend re-check that the
// version is still the same draft bytes — if the draft was edited or
// approved mid-flight, the run refuses instead of executing changed bytes.
export async function executeDraftTestRun({ workspaceId, projectId = null, tool, version, args = {}, actor = {} }) {
  const slug = tool.slug;
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  if (Buffer.byteLength(JSON.stringify(args ?? {})) > 64 * 1024) return { state: 'error', statusCode: 413, code: 'invalid_args', message: 'test-run fixture exceeds the 64KB argument cap', duration_ms: elapsed() };
  const schemaErrors = validateArgs(version.input_schema, args);
  if (schemaErrors.length) return { state: 'error', statusCode: 422, code: 'invalid_args', message: `custom/${slug} test-run arguments do not match its input schema: ${schemaErrors.join('; ')}`, duration_ms: elapsed() };

  if (version.kind === 'code') {
    const secrets = {};
    const secretValues = [];
    for (const ref of version.code?.secret_refs || []) {
      const v = await resolveSecretValue(workspaceId, ref);
      if (v == null) return { state: 'error', statusCode: 502, code: 'secret_not_found', message: `custom/${slug}: the code's secret reference '${ref}' has no sealed value in this workspace — set it before test-running`, duration_ms: elapsed() };
      secrets[ref] = v;
      secretValues.push(v);
    }
    const scrubMany = (text) => { let t = String(text ?? ''); for (const secret of secretValues) if (secret) t = t.split(secret).join('[redacted]'); return t; };
    const run = await runSandboxedCode({ code: String(version.code?.source || ''), input: args ?? {}, secrets, timeoutMs: version.timeout_ms ?? null });
    const logs = (run.logs || []).map((l) => scrubMany(l)).join('\n').slice(0, CODE_LOG_MAX_CHARS).split('\n').filter((l) => l !== '');
    if (!run.ok) return { state: 'error', statusCode: 502, code: run.code || 'code_error', message: `custom/${slug}: ${scrubMany(run.error || 'the code failed').slice(0, 300)}`, logs, duration_ms: run.duration_ms ?? elapsed() };
    let result = run.value;
    if (secretValues.length) {
      const text = scrubMany(JSON.stringify(result ?? null));
      try { result = JSON.parse(text); } catch { result = text; }
    }
    return { state: 'ok', result, logs, duration_ms: run.duration_ms ?? elapsed() };
  }

  const endpoint = version.endpoint || {};
  try {
    assertTargetAllowed(endpoint.url);
    let secret = null;
    if (endpoint.auth?.secret_ref) {
      secret = await resolveSecretValue(workspaceId, endpoint.auth.secret_ref);
      if (!secret) throw fail('secret_not_found', `the endpoint's secret reference '${endpoint.auth.secret_ref}' has no sealed value in this workspace — set it before test-running`);
    }
    const envelope = {
      tool: `custom/${slug}`, version: version.version_num, content_hash: version.content_hash,
      workspace_id: Number(workspaceId), project_id: projectId ?? null, test_run: true,
      actor: { user_id: actor.user_id ?? null, api_key_id: actor.api_key_id ?? null, role_id: actor.role_id ?? null },
      args: args ?? {}, issued_at: new Date().toISOString(),
    };
    const bodyText = JSON.stringify(envelope);
    const signature = crypto.createHmac('sha256', signingKey(workspaceId, slug)).update(bodyText).digest('hex');
    const headers = {
      'content-type': 'application/json',
      'x-rankhub-tool': `custom/${slug}`,
      'x-rankhub-version': String(version.version_num),
      'x-rankhub-signature': signature,
      'x-rankhub-issued-at': envelope.issued_at,
      'x-rankhub-test-run': '1',
    };
    if (secret) {
      if (endpoint.auth.type === 'header') headers[String(endpoint.auth.header || 'X-Api-Key').toLowerCase()] = secret;
      else headers.authorization = `Bearer ${secret}`;
    }
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(10, Number(version.timeout_ms || endpoint.timeout_ms || DEFAULT_TIMEOUT_MS)));
    const beforeSend = async () => {
      const current = await getVersionRow(workspaceId, tool.id, version.id);
      if (!current || current.version.status !== 'draft' || current.version.content_hash !== version.content_hash) {
        throw fail('draft_changed', 'the draft changed (or was approved) while the test-run was in flight — nothing was sent');
      }
    };
    const controller = new AbortController();
    let timer = null;
    const res = await Promise.race([
      transport({ url: endpoint.url, method: endpoint.method || 'POST', headers, body: bodyText, timeoutMs, signal: controller.signal, beforeSend }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(fail('endpoint_timeout', `endpoint did not answer within ${timeoutMs}ms`)), timeoutMs); }),
    ]).finally(() => { if (timer) clearTimeout(timer); controller.abort(); });
    if (res.status >= 300 && res.status < 400) throw fail('endpoint_redirect_refused', `endpoint answered ${res.status} redirect — redirects are never followed (the target host is pinned by the draft definition)`);
    if (res.status < 200 || res.status >= 300) throw fail('endpoint_error', `endpoint answered HTTP ${res.status}`);
    const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '');
    if (Buffer.byteLength(text) > RESPONSE_CAP_BYTES) throw fail('endpoint_response_too_large', `endpoint response exceeded the ${RESPONSE_CAP_BYTES} byte cap`);
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw fail('endpoint_invalid_response', 'endpoint response was not valid JSON'); }
    if (!parsed || typeof parsed !== 'object') throw fail('endpoint_invalid_response', 'endpoint response was not a JSON object');
    if (secret && [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64'), Buffer.from(secret).toString('base64url')]
      .some((value) => JSON.stringify(parsed).includes(JSON.stringify(value).slice(1, -1)))) throw fail('endpoint_invalid_response', 'Credential echo refused.');
    return { state: 'ok', result: parsed.result ?? parsed, duration_ms: elapsed() };
  } catch (e) {
    if (e.code === 'harness_paused') throw e;
    const code = ['endpoint_unreachable', 'endpoint_timeout', 'endpoint_invalid_response', 'endpoint_response_too_large',
      'endpoint_redirect_refused', 'ssrf_refused', 'secret_not_found', 'draft_changed', 'signing_unavailable'].includes(e.code) ? e.code : 'endpoint_error';
    const statusCode = code === 'ssrf_refused' ? 422 : code === 'draft_changed' ? 409 : 502;
    return { state: 'error', statusCode, code, message: `Endpoint test-run failed (${code}).`, duration_ms: elapsed() };
  }
}
