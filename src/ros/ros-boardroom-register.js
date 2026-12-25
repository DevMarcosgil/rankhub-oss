// The board is an owner-maintained register. Recording a decision grants no
// authority, sends no invitations, files no returns and moves no money.
import { createHash } from 'node:crypto';
import { q } from '../db.js';
import { fail, idOf, str, txRetry } from '../crm/store.js';
import { addDays, checkRange } from '../books/financials.js';

export const topics = [
  ['ownership', 'Ownership and authority', 'Formation records, cap table, voting rights and approvals to sell.'],
  ['financials', 'Financial performance', 'Three years of monthly statements, current year, reconciliations and support for adjustments.'],
  ['tax', 'Tax and filings', 'Filed returns, payment receipts, registrations and unresolved notices.'],
  ['working-capital', 'Working capital and debt', 'Aged receivables, payables, inventory, loans, liens and payoff terms.'],
  ['customers', 'Customer continuity', 'Concentration, retention, backlog, renewal dates and contracts requiring consent.'],
  ['operations', 'Owner independence', 'Process owners, backups, pricing rules and evidence of operations during an owner absence.'],
  ['people', 'Team and succession', 'Org chart, roles, retention plans, contractor agreements and training records.'],
  ['licenses', 'Permits and insurance', 'Renewal dates, claims, transfer rules and qualifying individuals.'],
  ['assets', 'Assets, IP and systems', 'Title and lease records, software rights, domains, access transfer and backups.'],
  ['risks', 'Legal and operational risks', 'Disputes, warranties, safety records, compliance issues and remediation plans.'],
  ['handoff', 'Closing and transition', 'Buyer requests, required consents, closing conditions and handover responsibilities.'],
].map(([key, title, prompt]) => ({ key, title, prompt }));

const starts = { decision: 'proposed', meeting: 'scheduled', director: 'active', filing: 'due', diligence: 'review' };
const transitions = {
  proposed: ['approved', 'deferred', 'declined'], deferred: ['approved', 'declined', 'proposed'],
  approved: ['completed', 'withdrawn'], declined: ['proposed'], completed: [], withdrawn: [],
  scheduled: ['recorded', 'cancelled'], recorded: [], cancelled: [],
  active: ['retired'], retired: [], due: ['filed', 'cancelled'], filed: [],
  review: ['verified'], verified: ['review'],
};
const cycles = { once: 0, monthly: 1, quarterly: 3, annually: 12 };
const keys = s => [s.workspaceId, s.projectId];
const scoped = 'workspace_id=? AND project_id=?';
const date = value => {
  if (typeof value !== 'string' || value < '1900-01-01' || value > '9998-12-31') fail(400, 'Choose a valid due date.');
  checkRange(value, value);
  return value;
};
function text(value, label, max = 160) {
  if (typeof value !== 'string' || /[\u0000-\u001F\u007F]/.test(value)) fail(400, label + ' must fit on one line.');
  return str(value, { min: 1, max, label });
}
function noteOf(input) {
  if (typeof input.note !== 'string') fail(400, 'Record a note for the board.');
  return str(input.note, { min: 1, max: 4000, label: 'Notes or evidence' });
}

// Retain the original day after February or a shorter quarter.
export function nextDue(due, cycle, anchorDay) {
  const [year, month] = due.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + cycles[cycle], 0));
  last.setUTCDate(Math.min(last.getUTCDate(), anchorDay));
  return date(last.toISOString().slice(0, 10));
}

// Optional decision briefs are captured alongside the change they describe.
// Votes are a reported tally only. No threshold or authority is inferred.
const parseBrief = value => typeof value === 'string' ? JSON.parse(value) : value;
const tally = ['votesFor','votesAgainst','abstain'];
function decisionBrief(input,prior,state) {
  const has = k => input[k] !== '' && input[k] != null;
  if (!prior && !['alternative','limit','metric','checkpoint','outcome',...tally].some(has)) return null;
  const combined = { ...prior,...input };
  const brief = {
    alternative:text(combined.alternative,'Alternative',300), limit:text(combined.limit,'Stop condition',300),
    metric:text(combined.metric,'Measure of success',300), checkpoint:date(combined.checkpoint),
  };
  if (tally.some(has) || prior?.votesFor != null) {
    for (const key of tally) {
      const count = combined[key];
      if (!['number','string'].includes(typeof count) || !/^\d{1,6}$/.test(count)) fail(400,'Enter all three vote counts as whole numbers.');
      brief[key] = Number(count);
    }
  }
  if (state === 'completed') brief.outcome = text(input.outcome,'Result against the measure',500);
  else if (has('outcome')) fail(400,'Record the result when marking this decision complete.');
  return brief;
}

async function log(db, s, item, note) {
  if (item.brief) {
    await db.run(`INSERT INTO ros_board_decision_notes (workspace_id,project_id,item_id,revision,brief)
      VALUES (?,?,?,?,?)`, [...keys(s),item.id,item.revision,JSON.stringify(item.brief)]);
  }
  await db.run(`INSERT INTO ros_board_history (workspace_id,project_id,item_id,revision,actor_id,due_on,lead_name,state,note)
    VALUES (?,?,?,?,?,?,?,?,?)`, [...keys(s), item.id, item.revision, s.userId, item.due, item.lead, item.state, note]);
}
async function insert(db, s, key, data) {
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const prior = await db.get(`SELECT id,submission_hash FROM ros_board_items WHERE ${scoped} AND created_by=? AND request_key=? FOR UPDATE`,
    [...keys(s), s.userId, key]);
  if (prior) {
    if (prior.submission_hash !== hash) fail(409, 'That form has already been used. Refresh before adding another record.');
    return prior.id;
  }
  const state = starts[data.kind];
  const result = await db.run(`INSERT INTO ros_board_items
    (workspace_id,project_id,created_by,request_key,submission_hash,kind,topic,title,lead_name,due_on,repeat_cycle,anchor_day,state)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...keys(s), s.userId, key, hash, data.kind, data.topic, data.title, data.lead,
    data.due, data.repeat, data.anchor, state]);
  await log(db, s, { ...data, id: result.insertId, revision: 1, state }, data.note);
  return result.insertId;
}

export async function addItem(s, input) {
  const { kind, request_key: key, repeat = 'once' } = input;
  if (typeof key !== 'string' || !/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(key)) fail(400, 'Refresh this form to start a new record.');
  if (typeof kind !== 'string' || !Object.hasOwn(starts, kind)) fail(400, 'Choose a record type.');
  if (typeof repeat !== 'string' || !Object.hasOwn(cycles, repeat) || (kind !== 'filing' && repeat !== 'once')) fail(400, 'Choose a filing frequency.');
  const topic = kind === 'diligence' ? topics.find(t => t.key === input.topic) : null;
  if (kind === 'diligence' && !topic) fail(400, 'Choose a diligence topic.');
  const due = date(input.due);
  const data = { kind, topic: topic?.key ?? null, title: topic?.title || text(input.title, 'Title'),
    lead: text(input.lead, 'Responsible person', 100), due, repeat, anchor: Number(due.slice(-2)), note: noteOf(input) };
  if (kind === 'decision') {
    const brief = decisionBrief(input,null,'proposed');
    if (brief) data.brief = brief;
  }
  try {
    return await txRetry(db => insert(db, s, key, data));
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') fail(409, 'This record already exists. Refresh to see it.');
    throw err;
  }
}

export async function updateItem(s, id, input) {
  const revision = idOf(input.revision, 'Revision');
  const itemId = idOf(id);
  const note = noteOf(input);
  const state = input.state;
  return txRetry(async db => {
    const current = await db.get(`SELECT id,kind,title,lead_name AS lead,state,revision,repeat_cycle,anchor_day,
      DATE_FORMAT(due_on,'%Y-%m-%d') AS due FROM ros_board_items WHERE ${scoped} AND id=? FOR UPDATE`, [...keys(s), itemId]);
    if (!current) fail(404, 'Record not found.');
    if (current.revision !== revision) fail(409, 'This record changed. Refresh before recording a new decision.');
    const open = transitions[current.state];
    if (!open.length || !(open.includes(state) || state === current.state)) fail(400, 'Choose an available next step.');
    let brief;
    if (current.kind === 'decision') {
      const prior = await db.get(`SELECT brief FROM ros_board_decision_notes WHERE ${scoped} AND item_id=? AND revision=?`,
        [...keys(s),itemId,revision]);
      brief = decisionBrief(input,parseBrief(prior?.brief),state);
    }
    const lead = input.lead ? text(input.lead, 'Responsible person', 100) : current.lead;
    const due = input.due ? date(input.due) : current.due;
    const anchor = due === current.due ? current.anchor_day : Number(due.slice(-2));
    await db.run(`UPDATE ros_board_items SET state=?, revision=revision+1, lead_name=?, due_on=?, anchor_day=?
      WHERE ${scoped} AND id=? AND revision=?`, [state, lead, due, anchor, ...keys(s), itemId, revision]);
    await log(db, s, { id: itemId, revision: revision + 1, state, lead, due, brief }, note);
    if (state === 'filed' && current.repeat_cycle !== 'once') {
      await insert(db, s, 'renew-' + itemId, { kind: 'filing', topic: null, title: current.title, lead, anchor,
        due: nextDue(due, current.repeat_cycle, anchor), repeat: current.repeat_cycle,
        note: 'Next review after filing #' + itemId + '. Confirm this date with the issuing authority.' });
    }
    return itemId;
  });
}

export async function readRegister(s, today) {
  // Single point-in-time read so no revision can be separated from its note.
  const rows = await q(`SELECT i.id,i.kind,i.topic,i.title,i.lead_name AS lead,i.state,i.revision,i.repeat_cycle,
      DATE_FORMAT(i.due_on,'%Y-%m-%d') AS due,h.actor_id,h.state AS event,h.lead_name AS event_lead,h.note,
      DATE_FORMAT(h.due_on,'%Y-%m-%d') AS event_due,h.created_at,d.brief
    FROM ros_board_items i JOIN ros_board_history h ON h.workspace_id=i.workspace_id AND h.project_id=i.project_id AND h.item_id=i.id
    LEFT JOIN ros_board_decision_notes d ON d.workspace_id=h.workspace_id AND d.project_id=h.project_id
      AND d.item_id=h.item_id AND d.revision=h.revision
    WHERE i.workspace_id=? AND i.project_id=? ORDER BY i.due_on, i.id, h.revision`, keys(s));
  const map = new Map();
  const soon = addDays(today, 30);
  for (const row of rows) {
    const { actor_id, event, event_lead, event_due, note, created_at, brief:raw, ...item } = row;
    if (!map.has(item.id)) {
      const pending = ['proposed','deferred','approved','review','scheduled','due','active'].includes(item.state);
      map.set(item.id, { ...item, choices: transitions[item.state], pending,
        late: pending && item.due < today, soon: pending && item.due >= today && item.due <= soon, history: [] });
    }
    const entry = map.get(item.id);
    const brief = parseBrief(raw);
    if (brief) {
      entry.brief = brief;
      entry.reviewDue = entry.pending && brief.checkpoint <= today;
    }
    entry.history.push({ ...(brief ? {brief} : {}), actor_id, state: event, lead: event_lead, due: event_due, note, created_at });
  }
  const items = [...map.values()];
  const verified = items.filter(i => i.kind === 'diligence' && i.state === 'verified').length;
  return { items, readiness: { topics, verified }, overdue: items.filter(i => i.late).length, soon: items.filter(i => i.soon).length };
}

// Calendar downloads include only open meetings and due filings. Escape text
// and fold at 75 octets without splitting a UTF-8 character (RFC 5545).
const fold = text => {
  let line = '', out = '';
  for (const ch of text) {
    if (Buffer.byteLength(line + ch) > 75) { out += line + '\r\n'; line = ' '; }
    line += ch;
  }
  return out + line;
};
export async function calendar(s) {
  const rows = await q(`SELECT id,title,revision,DATE_FORMAT(due_on,'%Y%m%d') AS day
    FROM ros_board_items WHERE ${scoped} AND state IN ('scheduled','due') ORDER BY due_on, id`, keys(s));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  return ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//RankHub//Board//EN',
    ...rows.flatMap(r => ['BEGIN:VEVENT', 'UID:board-' + s.workspaceId + '-' + s.projectId + '-' + r.id + '@rankhub',
      'DTSTAMP:' + stamp, 'SEQUENCE:' + r.revision, 'DTSTART;VALUE=DATE:' + r.day,
      fold('SUMMARY:' + r.title.replace(/[\\;,]/g, ch => '\\' + ch)), 'END:VEVENT']),
    'END:VCALENDAR', ''].join('\r\n');
}
