// IVR builder (GHL-754 to 756, 595 to 599, 501). A menu is a small JSON tree. This file is pure: it validates a tree, walks it
// with the digits a caller pressed, and renders one node to TwiML. The database and the webhook live in store.js / inbound.js.
//
// Node types
//   menu       { type:'menu', say|audio_url, timeout?, retries?, options:{ '1': node, '2': node, ... }, no_input?: node }
//   say        { type:'say', say|audio_url, next?: node }
//   forward    { type:'forward', to:'+15025551234', say?, timeout? }          (Connect to Call)
//   voicemail  { type:'voicemail', greeting? }                                  (Record Voicemail)
//   workflow   { type:'workflow', say?, next?: node }                           (Start IVR Trigger: raises ivr_started for a workflow)
//   hangup     { type:'hangup', say? }                                          (End Call)
// A caller's position is a path of keys, for example "1" or "1>2". Paths hold digits only, never a phone number or a name.
import * as T from './twiml.js';
import { toE164 } from './rules.js';

export const NODE_TYPES = ['menu', 'say', 'forward', 'voicemail', 'workflow', 'hangup'];
export const MAX_NODES = 40;
export const MAX_DEPTH = 4;
const KEY = /^[0-9*#]$/;
const E164 = /^\+[1-9]\d{7,14}$/;
const SAY_MAX = 600;

export class IvrError extends Error {}

function cleanSay(v, where) {
  const s = v == null ? '' : String(v).trim();
  if (s.length > SAY_MAX) throw new IvrError(`${where}: the spoken text is over ${SAY_MAX} characters`);
  return s;
}
function cleanAudio(v, where) {
  const s = v == null ? '' : String(v).trim();
  if (!s) return '';
  if (s.length > 300 || !/^https:\/\/[^\s<>"']+$/.test(s)) throw new IvrError(`${where}: the audio link must be an https address`);
  return s;
}

// Returns a clean copy of the tree (unknown keys dropped) or throws IvrError with a plain message.
export function normalizeTree(input) {
  let tree = input;
  if (typeof tree === 'string') { try { tree = JSON.parse(tree); } catch { throw new IvrError('The menu is not valid JSON'); } }
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) throw new IvrError('The menu must be a JSON object');
  let count = 0;
  const walk = (n, depth, where) => {
    if (!n || typeof n !== 'object' || Array.isArray(n)) throw new IvrError(`${where}: expected a menu step`);
    if (!NODE_TYPES.includes(n.type)) throw new IvrError(`${where}: type must be one of ${NODE_TYPES.join(', ')}`);
    if (depth > MAX_DEPTH) throw new IvrError(`${where}: menus go at most ${MAX_DEPTH} levels deep`);
    if (++count > MAX_NODES) throw new IvrError(`Use at most ${MAX_NODES} steps in one menu`);
    const out = { type: n.type };
    const sayText = cleanSay(n.say, where); if (sayText) out.say = sayText;
    const audio = cleanAudio(n.audio_url, where); if (audio) out.audio_url = audio;
    if (n.type === 'menu') {
      const keys = Object.keys(n.options || {});
      if (!keys.length) throw new IvrError(`${where}: a menu needs at least one option`);
      if (keys.length > 12) throw new IvrError(`${where}: a menu has at most 12 options`);
      if (!out.say && !out.audio_url) throw new IvrError(`${where}: a menu needs something to say`);
      out.options = {};
      for (const k of keys.sort()) {
        if (!KEY.test(k)) throw new IvrError(`${where}: option keys are one of 0-9, * or #`);
        out.options[k] = walk(n.options[k], depth + 1, `${where} > ${k}`);
      }
      const timeout = Number(n.timeout ?? 6); const retries = Number(n.retries ?? 2);
      if (!Number.isInteger(timeout) || timeout < 3 || timeout > 20) throw new IvrError(`${where}: timeout is 3 to 20 seconds`);
      if (!Number.isInteger(retries) || retries < 0 || retries > 3) throw new IvrError(`${where}: retries is 0 to 3`);
      out.timeout = timeout; out.retries = retries;
      if (n.no_input) out.no_input = walk(n.no_input, depth + 1, `${where} > no_input`);
    } else if (n.type === 'forward') {
      const to = toE164(n.to);
      if (!E164.test(to)) throw new IvrError(`${where}: forward needs a number such as +15025550123`);
      out.to = to;
      const t = Number(n.timeout ?? 20);
      if (!Number.isInteger(t) || t < 5 || t > 60) throw new IvrError(`${where}: ring time is 5 to 60 seconds`);
      out.timeout = t;
    } else if (n.type === 'voicemail') {
      const g = cleanSay(n.greeting, where); if (g) out.greeting = g;
    } else if (n.type === 'say' || n.type === 'workflow') {
      if (n.type === 'say' && !out.say && !out.audio_url) throw new IvrError(`${where}: say needs something to say`);
      if (n.next) out.next = walk(n.next, depth + 1, `${where} > next`);
    }
    return out;
  };
  return walk(tree, 1, 'menu');
}

export function nodeAt(tree, path) {
  let node = tree;
  const keys = String(path || '').split('>').filter((k) => k !== '');
  for (const k of keys) {
    if (k === 'n') node = node?.next; // 'n' = the step after a say / workflow node
    else if (k === 'x') node = node?.no_input;
    else node = node?.options?.[k];
    if (!node) return null;
  }
  return node || null;
}
export const childPath = (path, key) => (path ? `${path}>${key}` : String(key));
export const PATH_RE = /^(?:[0-9*#nx](?:>[0-9*#nx]){0,9})?$/;

// Render the node at `path`. urls: { digits(path), render(path, retry), dialStatus, voicemail(done), recording, whisper }, built by the caller.
// Returns { twiml, enterWorkflow } where enterWorkflow is true when the caller just entered a workflow node.
export function renderNode(tree, path, ctx, { retry = 0 } = {}) {
  const node = nodeAt(tree, path);
  if (!node) return { twiml: T.response(T.say('Sorry, that option is not available.'), T.hangup()), enterWorkflow: false };
  const { urls, callerId, record } = ctx;
  switch (node.type) {
    case 'menu': {
      const g = T.gather({ action: urls.digits(path), prompts: [T.prompt(node)], timeout: node.timeout });
      // No key pressed: Twilio runs the verbs after <Gather>. Retry the menu, then the no_input step, then hang up.
      const after = retry < node.retries ? T.redirect(urls.render(path, retry + 1))
        : node.no_input ? T.redirect(urls.render(childPath(path, 'x'), 0))
          : T.say('We did not get a selection. Goodbye.') + T.hangup();
      return { twiml: T.response(g, after), enterWorkflow: false };
    }
    case 'say': {
      const next = node.next ? T.redirect(urls.render(childPath(path, 'n'), 0)) : T.hangup();
      return { twiml: T.response(T.prompt(node), next), enterWorkflow: false };
    }
    case 'forward':
      return { twiml: T.response(T.prompt(node), T.dial({ number: node.to, callerId, timeout: node.timeout, action: urls.dialStatus, record, recordingCallback: urls.recording, whisperUrl: urls.whisper })), enterWorkflow: false };
    case 'voicemail':
      return { twiml: T.response(T.say(node.greeting || 'Please leave a message after the tone.'), T.record({ action: urls.voicemail, callback: urls.recording })), enterWorkflow: false };
    case 'workflow': {
      const next = node.next ? T.redirect(urls.render(childPath(path, 'n'), 0)) : T.hangup();
      return { twiml: T.response(T.prompt(node), next), enterWorkflow: true };
    }
    case 'hangup':
    default:
      return { twiml: T.response(T.prompt(node), T.hangup()), enterWorkflow: false };
  }
}

// The caller pressed `digit` on the menu at `path`. Returns the path to render next, or null when the key is not an option.
export function choose(tree, path, digit) {
  const node = nodeAt(tree, path);
  if (!node || node.type !== 'menu') return null;
  const d = String(digit ?? '').slice(0, 1);
  return KEY.test(d) && node.options[d] ? childPath(path, d) : null;
}

// Which workflow-IVR actions a tree uses (for the builder's "what this menu does" summary).
export function summarize(tree) {
  const out = { steps: 0, menus: 0, forwards: 0, voicemails: 0, workflows: 0 };
  const walk = (n) => {
    if (!n) return;
    out.steps++;
    if (n.type === 'menu') { out.menus++; Object.values(n.options).forEach(walk); walk(n.no_input); }
    if (n.type === 'forward') out.forwards++;
    if (n.type === 'voicemail') out.voicemails++;
    if (n.type === 'workflow') { out.workflows++; walk(n.next); }
    if (n.type === 'say') walk(n.next);
  };
  walk(tree);
  return out;
}

// ---------- workflow-based IVR (GHL-595 to 599) ----------
// A workflow that uses the IVR steps (play_message, gather_input_on_call, connect_to_call, end_call, record_voicemail) is compiled
// into a menu tree, which the call-time code above runs. Steps follow `next` (else list order); a gather step routes each key to a
// step id with its `routes` setting ("1=s3,2=s4"). Other step types are skipped. A loop is refused.
export const IVR_STEP_TYPES = ['play_message', 'gather_input_on_call', 'connect_to_call', 'end_call', 'record_voicemail'];
export function treeFromSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const byId = new Map(list.map((s) => [s.id, s]));
  const nextOf = (s) => (s.next ? (s.next === 'end' ? null : byId.get(s.next) || null) : list[list.findIndex((x) => x.id === s.id) + 1] || null);
  const build = (s, seen) => {
    if (!s) return { type: 'hangup' };
    if (seen.has(s.id)) throw new IvrError(`Step ${s.id} loops back to an earlier step`);
    const path = new Set(seen).add(s.id);
    const c = s.config || {};
    switch (s.type) {
      case 'play_message': return { type: 'say', say: c.message, audio_url: c.audio_url, next: build(nextOf(s), path) };
      case 'gather_input_on_call': {
        const options = {};
        for (const part of String(c.routes || '').split(',').map((x) => x.trim()).filter(Boolean)) {
          const [key, id] = part.split('=').map((x) => x.trim());
          if (!byId.has(id)) throw new IvrError(`Step ${s.id}: route ${part} points to a step that does not exist`);
          options[key] = build(byId.get(id), path);
        }
        return { type: 'menu', say: c.prompt, timeout: c.timeout ? Number(c.timeout) : undefined, retries: c.retries ? Number(c.retries) : undefined, options };
      }
      case 'connect_to_call': return { type: 'forward', to: c.number, timeout: c.ring_seconds ? Number(c.ring_seconds) : undefined };
      case 'end_call': return { type: 'hangup', say: c.message };
      case 'record_voicemail': return { type: 'voicemail', greeting: c.greeting };
      default: return build(nextOf(s), path);
    }
  };
  const first = list.find((s) => IVR_STEP_TYPES.includes(s.type));
  if (!first) throw new IvrError('This workflow has no IVR steps');
  return normalizeTree(build(first, new Set()));
}
