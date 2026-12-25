// W10.4 (GoHighLevel parity, 2026-11-11): developer-platform endpoints under /api/v1, registered inside v1Routes so the
// key auth, the scope check (a GET needs read; any other method needs write, src/security.js permissionFor) and the per-key
// rate limit all apply. Each group has its own env flag and is registered only when that flag is '1' at startup: with the
// flags off the API answers exactly as it did before (an unknown route).
//   RANKHUB_API_COUNTDOWN=1       /api/v1/countdown-timers ...                 (D-A6-085, timers and their archive)
//   RANKHUB_API_EMAIL_READ=1      GET /api/v1/email/campaigns ... templates    (D-A6-084, reads only)
//   RANKHUB_API_INBOUND_RECORD=1  POST /api/v1/conversations/inbound-messages  (D-A6-081, records a reply, never sends it)
//   RANKHUB_WEBHOOK_LOG_SEARCH=1  GET /api/v1/webhooks/deliveries              (GHL-246, search and filter only)
// Every query is limited to the key's workspace and to one project of it: ?project=<id> (or body.project), default the
// workspace's first project. A foreign id answers 404, never the row. Key idle expiry (D-A6-078) is in src/api/keys.js.
import { q, one } from '../db.js';
import { withFlags } from '../context.js';
import * as store from '../crm/store.js';
import * as cd from '../crm/countdown.js';
import * as wh from '../crm/webhooks.js';
import * as et from '../crm/email-templates.js';
import { readBlocks } from '../crm/email-builder.js';

export const W104_FLAGS = {
  countdown: 'RANKHUB_API_COUNTDOWN',
  emailRead: 'RANKHUB_API_EMAIL_READ',
  inboundRecord: 'RANKHUB_API_INBOUND_RECORD',
  webhookLog: 'RANKHUB_WEBHOOK_LOG_SEARCH',
};
export const w104On = (name) => process.env[W104_FLAGS[name]] === '1';

class W104Error extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const positive = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const isTrue = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
// limit 1..200 and offset 0..100000 are clamped; anything that is not a whole number is a 400, never sent to SQL.
const wholeParam = (v, dflt, min, max, name) => {
  if (v === undefined || v === null || v === '') return dflt;
  const s = String(v);
  if (!/^\d+$/.test(s)) throw new W104Error(400, 'bad_request', `${name} must be a whole number`);
  return Math.max(min, Math.min(max, Number(s)));
};
const pageArgs = (query = {}) => ({ limit: wholeParam(query.limit, 25, 1, 200, 'limit'), offset: wholeParam(query.offset, 0, 0, 100000, 'offset') });
const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

const campaignOut = (c) => ({ id: Number(c.id), name: c.name, channel: c.channel, subject: c.subject, status: c.status, list_id: c.list_id == null ? null : Number(c.list_id), snapshot_at: c.snapshot_at, created_at: c.created_at });
const templateOut = (t) => ({ id: Number(t.id), name: t.name, category: t.category, subject: t.subject, revision: Number(t.revision), created_at: t.created_at, updated_at: t.updated_at, blocks: readBlocks(t.blocks) });

export function parityW104Routes(app, { sendError }) {
  // The project a call works in. A foreign or unknown project id answers 404.
  async function scopeOf(req) {
    const ws = req.auth.workspace.id;
    const raw = req.query?.project ?? body(req).project;
    const hasRaw = raw != null && raw !== '';
    const id = hasRaw ? positive(raw) : null;
    if (hasRaw && !id) throw new W104Error(400, 'bad_request', 'project must be a project id');
    const p = id ? await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [id, ws])
      : await one('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 1', [ws]);
    if (!p) throw new W104Error(404, 'not_found', 'No such project in this workspace.');
    return { workspaceId: ws, projectId: p.id, userId: req.auth.user.id, role: req.auth.user.role };
  }
  // A CRM refusal keeps its status and message; anything else is a server error for the log.
  const handle = (fn) => async (req, reply) => {
    try { return await fn(req, reply); } catch (e) {
      if (e instanceof W104Error) return sendError(reply, e.status, e.code, e.message);
      if (e.crm || e.statusCode) return sendError(reply, e.statusCode, e.statusCode === 404 ? 'not_found' : e.statusCode === 409 ? 'conflict' : 'bad_request', e.message);
      throw e;
    }
  };

  if (w104On('countdown')) {
    app.get('/api/v1/countdown-timers', handle(async (req) => {
      const scope = await scopeOf(req);
      return { timers: await cd.listTimers(scope, { archived: isTrue(req.query?.archived) }) };
    }));
    app.get('/api/v1/countdown-timers/:id', handle(async (req) => {
      const scope = await scopeOf(req);
      return { timer: cd.timerOut(await cd.readTimer(scope, req.params.id)) };
    }));
    app.post('/api/v1/countdown-timers', handle(async (req, reply) => {
      const scope = await scopeOf(req);
      const input = { ...body(req) };
      delete input.timer_id; // a create never updates an existing timer
      const r = await cd.saveTimer(scope, input);
      return reply.code(201).send({ timer: cd.timerOut(await cd.readTimer(scope, r.id)), token: r.token });
    }));
    app.put('/api/v1/countdown-timers/:id', handle(async (req) => {
      const scope = await scopeOf(req);
      await cd.saveTimer(scope, { ...body(req), timer_id: req.params.id });
      return { timer: cd.timerOut(await cd.readTimer(scope, req.params.id)) };
    }));
    app.post('/api/v1/countdown-timers/:id/archive', handle(async (req) => {
      const scope = await scopeOf(req);
      return cd.archiveTimer(scope, { timer_id: req.params.id, archived: body(req).archived ?? '1' });
    }));
  }

  if (w104On('emailRead')) {
    async function readEmail(scope,id){
      const row=await et.readCampaign(scope,id);
      if(row.channel!=='email')throw new W104Error(404,'not_found','Campaign not found.');
      return row;
    }
    app.get('/api/v1/email/campaigns', handle(async (req) => {
      const scope = await scopeOf(req);
      const { limit, offset } = pageArgs(req.query);
      const total = await one("SELECT COUNT(*) AS n FROM crm_campaigns WHERE workspace_id=? AND project_id=? AND channel='email'", [scope.workspaceId, scope.projectId]);
      const rows = await q(`SELECT id, name, channel, subject, status, list_id, snapshot_at, created_at FROM crm_campaigns WHERE workspace_id=? AND project_id=? AND channel='email' ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`, [scope.workspaceId, scope.projectId]);
      return { items: rows.map(campaignOut), total: Number(total?.n || 0), limit, offset };
    }));
    app.get('/api/v1/email/campaigns/:id', handle(async (req) => {
      const scope = await scopeOf(req);
      return { campaign: campaignOut(await readEmail(scope, req.params.id)) };
    }));
    app.get('/api/v1/email/campaigns/:id/stats', handle(async (req) => {
      const scope = await scopeOf(req);
      await readEmail(scope, req.params.id); // 404 for a campaign of another project, before any count
      return { stats: await et.campaignStats(scope, req.params.id) };
    }));
    app.get('/api/v1/email/templates', handle(async (req) => {
      const scope = await scopeOf(req);
      const { limit, offset } = pageArgs(req.query);
      const where = ['workspace_id=?', 'project_id=?'];
      const args = [scope.workspaceId, scope.projectId];
      const cat = String(req.query?.category || '').slice(0, 40);
      if (cat) { where.push('category=?'); args.push(cat); }
      const term = String(req.query?.search || '').trim().slice(0, 60);
      if (term) { const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`; where.push('(name LIKE ? OR subject LIKE ?)'); args.push(like, like); }
      const total = await one(`SELECT COUNT(*) AS n FROM crm_email_templates WHERE ${where.join(' AND ')}`, args);
      const rows = await q(`SELECT id, name, category, subject, revision, created_at, updated_at FROM crm_email_templates WHERE ${where.join(' AND ')} ORDER BY name, id LIMIT ${limit} OFFSET ${offset}`, args);
      return { items: rows.map((t) => ({ id: Number(t.id), name: t.name, category: t.category, subject: t.subject, revision: Number(t.revision), created_at: t.created_at, updated_at: t.updated_at })), total: Number(total?.n || 0), limit, offset };
    }));
    app.get('/api/v1/email/templates/:id', handle(async (req) => {
      const scope = await scopeOf(req);
      return { template: templateOut(await et.readTemplate(scope, req.params.id)) };
    }));
  }

  if (w104On('inboundRecord')) {
    // Records a reply that arrived outside RankHub (for example a text that came in on another phone) on the contact's
    // thread. Nothing is sent: the message row is stored as received, the way the chat widget stores a visitor's message.
    // Automations are skipped, so recording a reply never starts a workflow.
    app.post('/api/v1/conversations/inbound-messages', handle(async (req) => {
      const scope = await scopeOf(req);
      const b = body(req);
      const contactId = positive(b.contact_id);
      if (!contactId) throw new W104Error(400, 'bad_request', 'contact_id is required');
      const channel = String(b.channel || '');
      if (!['sms', 'email'].includes(channel)) throw new W104Error(400, 'bad_request', 'channel must be sms or email');
      const text = String(b.body ?? '').trim();
      if (!text) throw new W104Error(400, 'bad_request', 'body is required');
      if (text.length > 5000) throw new W104Error(400, 'bad_request', 'body is longer than 5000 characters');
      const from = String(b.from || '').trim().slice(0, 254);
      const contact = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [contactId, scope.workspaceId, scope.projectId]);
      if (!contact) throw new W104Error(404, 'not_found', 'No such contact in this project.');
      return withFlags({ skipAutomations: true }, () => store.tx(async (db) => {
        await db.run('INSERT IGNORE INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, contactId, channel]);
        const conv = await db.get('SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel=?', [scope.workspaceId, scope.projectId, contactId, channel]);
        // source_type 'api' keeps this record out of the AI reply sweep and the campaign reply count (ai/conversation-ai.js, crm/campaign-run.js).
        const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, created_by, source_type) VALUES (?,?,?,?,'inbound',?,'',?,'received',?,'api')",
          [scope.workspaceId, scope.projectId, conv.id, channel, from, text, scope.userId ?? null]);
        await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=NOW(3), last_preview=? WHERE id=? AND workspace_id=? AND project_id=?', [m.insertId, text.slice(0, 200), conv.id, scope.workspaceId, scope.projectId]);
        await store.activity(db, scope, 'api.inbound.recorded', m.insertId, `${channel} reply recorded on contact ${contactId}`);
        return { conversation_id: Number(conv.id), message_id: Number(m.insertId), status: 'received', sent: false };
      }));
    }));
  }

  if (w104On('webhookLog')) {
    app.get('/api/v1/webhooks/deliveries', handle(async (req) => {
      const scope = await scopeOf(req);
      const f = req.query || {};
      const { limit, offset } = pageArgs(f);
      return wh.searchDeliveries(scope, { endpointId: f.endpoint_id, status: f.status, event: f.event, text: f.q, limit, offset });
    }));
  }
}
