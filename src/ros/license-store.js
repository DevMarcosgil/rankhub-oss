import { createHash } from 'node:crypto';
import { q } from '../db.js';
import { txRetry, activity, fail } from '../crm/store.js';
import { isIP } from 'node:net';
import { types,cycles,phases,industries,planChecks,nextDeadline } from './license-research.js';
import { states, levels, statuses, starterChecks } from './license-directory.js';

const ymd = day => day instanceof Date ? day.toISOString().slice(0, 10) : day;
const offsetDay = (day, delta) => ymd(new Date(Date.parse(day + 'T00:00:00Z') + delta * 86400000));

export function localToday(zone) {
  const now = new Date();
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: zone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch { return ymd(now); }
}

function text(input, name, max, required = false) {
  if (input == null) input = '';
  if (typeof input !== 'string' || (required && !input.trim()) || input.trim().length > max ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input) || (name !== 'Notes' && /[\r\n\t]/.test(input))) {
    fail(400, name + ' must be text up to ' + max + ' characters.');
  }
  return input.trim();
}

function integer(value, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!['number','string'].includes(typeof value) || !/^(0|[1-9]\d*)$/.test(String(value)) ||
    Number(value) < min || Number(value) > max) fail(400, 'Check ' + label + '.');
  return Number(value);
}

function deadline(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) || ymd(new Date(value)) !== value || value < '1900-01-01' || value >= '9999-12-31') {
    fail(400, 'Enter a valid calendar date.');
  }
  return value;
}

function sourceURL(input) {
  const raw=text(input,'Source URL',500);
  if(!raw) return '';
  try {
    const u=new URL(raw);
    if(u.protocol==='https:'&&!u.username&&!u.password&&!u.hash&&!u.port&&!u.search&&
      /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)&&!isIP(u.hostname)&&
      !/\.(?:local|internal|localhost|lan|home)$/i.test(u.hostname)&&u.href.length<=500) return u.href;
  } catch {}
  fail(400,'Use a public HTTPS agency page without a password, query or fragment.');
}
function dated(value,today) {
  const date=deadline(value);
  if(date&&date>today) fail(400,'Check the date. Future events cannot be recorded.');
  return date;
}
function record(body,today,prior=null) {
  if (!states.some(s => s.code === body.state) || typeof body.level !== 'string' || !Object.hasOwn(levels, body.level) ||
    typeof body.status !== 'string' || !Object.hasOwn(statuses, body.status)) fail(400, 'Choose a state, jurisdiction and status.');
  const type=body.type??prior?.type??'license';
  const cadence=body.cadence??prior?.cadence??'none';
  if(typeof type!=='string'||!Object.hasOwn(types,type)||typeof cadence!=='string'||!Object.hasOwn(cycles,cadence)||
      body.status==='closed') fail(400,'Choose a record type, schedule and status.');
  const expires=deadline(body.expires);
  if((cadence!=='none'||body.status==='scheduled')&&!expires) fail(400,'Enter the first confirmed deadline.');
  if(body.status==='exempt'&&cadence!=='none') fail(400,'Use a one-time review date for a determination that does not apply.');
  const anchor=expires===prior?.expires&&cadence===prior.cadence?prior.anchor:(expires?Number(expires.slice(-2)):null);
  return {
    state: body.state, level: body.level, status: body.status,type,cadence,anchor,
    title: text(body.title, 'Name', 140, true), authority: text(body.authority, 'Issuing office', 160, true),
    expires, days: integer(body.days ?? 30, 'reminder days', 1, 365),
    evidence: text(body.evidence, 'Evidence reference', 300, ['active','exempt','scheduled'].includes(body.status)),
    notes: text(body.notes, 'Notes', 2000),
    responsible:text(body.responsible??prior?.responsible,'Responsible role',80),
    source:sourceURL(body.source??prior?.source),
    checked:dated(body.checked??prior?.checked,today),
    recordedOn:prior?.recordedOn||null,
  };
}

function model(row, today) {
  const expires = ymd(row.expires_on);
  const archived = !!row.archived_at;
  const remindOn = expires ? offsetDay(expires, -row.reminder_days) : null;
  const cadence=row.cadence||'none';
  const type=row.record_type||'license';
  const anchor=row.anchor_day??null;
  const alert = archived ? 'archived' : row.status==='closed'?'closed': !expires ? 'undated' :
    expires < today ? (row.status === 'active' && ['insurance','license'].includes(type) ? 'expired' : 'overdue') :
    expires === today ? 'today' : remindOn <= today ? 'soon' : 'upcoming';
  return { id: row.id, state: row.state, title: row.title, level: row.jurisdiction, authority: row.authority,
    status: row.status, expires, days: row.reminder_days, remindOn, alert, archived, revision: row.revision,
    notes: row.notes, evidence: row.evidence,type,cadence,anchor,source:row.source_url||'',
    responsible:row.responsible||'',checked:ymd(row.checked_on)||null,recordedOn:ymd(row.recorded_on)||null,
    nextDue:nextDeadline(expires,cadence,anchor) };
}

function summary(items) {
  const open = items.filter(r => !r.archived&&r.status!=='closed');
  return { total: open.length, attention: open.filter(r => ['expired','overdue','today'].includes(r.alert)).length,
    soon: open.filter(r => r.alert === 'soon').length, undated: open.filter(r => !r.expires).length,
    research: open.filter(r => r.status === 'research').length };
}

// Grow receives aggregate counts only. Private notes and evidence stay on the owner's page.
export async function licensePulse(scope, zone) {
  const rows = await q(`SELECT expires_on, reminder_days, status, record_type FROM ros_business_licenses
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL`, [scope.workspaceId, scope.projectId]);
  const today = localToday(zone);
  return summary(rows.map(r => model(r, today)));
}

export async function licenseRegister(scope, zone) {
  const today = localToday(zone);
  const params = [scope.workspaceId, scope.projectId];
  const [rows, events] = await Promise.all([
    q(`SELECT id, state, jurisdiction, title, authority, status, expires_on, reminder_days, evidence, notes, revision, archived_at,
         record_type,cadence,anchor_day,responsible,source_url,checked_on,recorded_on
       FROM ros_business_licenses WHERE workspace_id=? AND project_id=?
       ORDER BY archived_at IS NOT NULL, expires_on IS NULL, expires_on, id`, params),
    q(`SELECT h.license_id, h.action, h.actor_id, h.old_expires, h.new_expires, h.status, h.evidence, h.created_at, l.title, l.state,
         h.record_type,h.cadence,h.checked_on,h.recorded_on,h.source_url
       FROM ros_license_history h JOIN ros_business_licenses l ON l.id=h.license_id
         AND l.workspace_id=h.workspace_id AND l.project_id=h.project_id
       WHERE h.workspace_id=? AND h.project_id=? ORDER BY h.id DESC LIMIT 50`, params),
  ]);
  const items = rows.map(r => model(r, today));
  return { today, items, summary: summary(items),
    history: events.map(r => ({ ...r, old_expires: ymd(r.old_expires), new_expires: ymd(r.new_expires),checked_on:ymd(r.checked_on),recorded_on:ymd(r.recorded_on) })) };
}

export async function saveLicense(scope, body, zone) {
  const today=localToday(zone);
  const { workspaceId: w, projectId: p, userId: user } = scope;
  const { action } = body;
  return txRetry(async db => {
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', [w,p])) fail(404, 'Business not found.');
    if (!await db.get("SELECT id FROM users WHERE workspace_id=? AND id=? AND role='owner' AND deactivated_at IS NULL FOR UPDATE",
      [w,user])) fail(403, 'The owner must make this change.');

    async function write(data, prior = null, hash = null, archive = false) {
      const values = [data.state, data.level, data.title, data.authority, data.status, data.expires, data.days, data.evidence, data.notes,
        data.type||'license',data.cadence||'none',data.anchor??null,data.responsible||'',data.source||'',data.checked||null,data.recordedOn||null];
      let id = prior?.id;
      if (prior) {
        await db.run(`UPDATE ros_business_licenses SET state=?,jurisdiction=?,title=?,authority=?,status=?,expires_on=?,
          reminder_days=?,evidence=?,notes=?,record_type=?,cadence=?,anchor_day=?,responsible=?,source_url=?,checked_on=?,recorded_on=?,archived_at=?,revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?`,
        [...values, archive ? new Date() : null, w,p,id]);
      } else {
        id = (await db.run(`INSERT INTO ros_business_licenses
          (workspace_id,project_id,template_hash,state,jurisdiction,title,authority,status,expires_on,reminder_days,evidence,notes,
            record_type,cadence,anchor_day,responsible,source_url,checked_on,recorded_on)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [w,p,hash,...values])).insertId;
      }
      const saved = await db.get(`SELECT * FROM ros_business_licenses WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE`, [w,p,id]);
      if (!saved || saved.revision !== (prior?.revision || 0) + 1 || !!saved.archived_at !== archive ||
        JSON.stringify(values) !== JSON.stringify([saved.state, saved.jurisdiction, saved.title, saved.authority, saved.status,
          ymd(saved.expires_on), saved.reminder_days, saved.evidence, saved.notes,saved.record_type,saved.cadence,saved.anchor_day,
          saved.responsible,saved.source_url,ymd(saved.checked_on),ymd(saved.recorded_on)])) fail(409, 'Could not verify the saved record.');
      await db.run(`INSERT INTO ros_license_history
        (workspace_id,project_id,license_id,actor_id,action,old_expires,new_expires,status,evidence,
         record_type,cadence,source_url,checked_on,recorded_on) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [w,p,id,user,action,prior?.expires || null,data.expires,data.status,data.evidence,
        saved.record_type,saved.cadence,saved.source_url,ymd(saved.checked_on),['submit','complete'].includes(action)?data.recordedOn:null]);
      await activity(db, scope, 'license.' + action, id, 'License register updated');
      return id;
    }

    if (action === 'start'||action==='plan') {
      const region = states.find(r => r.code === body.state);
      if (!region) fail(400, 'Choose a US state or DC.');
      const city = text(body.city, 'City or county', 100, true);
      if(action==='plan'&&(typeof body.phase!=='string'||!Object.hasOwn(phases,body.phase)||
          typeof body.industry!=='string'||!Object.hasOwn(industries,body.industry))) fail(400,'Choose an industry and stage.');
      const entries=action==='plan'?planChecks(region,body.industry,body.phase,city):
        starterChecks(region,text(body.trade,'Trade',60,true),city);
      let added = 0;
      for (const entry of entries) {
        // New locations add local checks, while existing state-wide tasks keep their edits.
        const parts = [region.code, entry.key, entry.title, entry.level === 'local' ? city : ''];
        const hash = createHash('sha256').update(JSON.stringify(parts).toLowerCase()).digest('hex');
        if (await db.get('SELECT id FROM ros_business_licenses WHERE workspace_id=? AND project_id=? AND template_hash=? FOR UPDATE',
          [w,p,hash])) continue;
        await write(entry, null, hash);
        added++;
      }
      return { added };
    }
    if (action === 'add') return { id: await write(record(body,today)) };
    if (!['edit','renew','archive','restore','submit','complete'].includes(action)) fail(400, 'Choose a license action.');
    const id = integer(body.id, 'record');
    const row = await db.get('SELECT * FROM ros_business_licenses WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE', [w,p,id]);
    if (!row) fail(404, 'Record not found.');
    if (row.revision !== integer(body.revision, 'revision') || !!row.archived_at !== (action === 'restore')) {
      fail(409, 'This record changed. Reload the register before trying again.');
    }
    const prior = model(row, '');
    let value = prior;
    if (action === 'edit') value = record(body,today,prior);
    if (action==='submit'||action==='complete') {
      const recurring=prior.cadence!=='none';
      const credential=['license','insurance'].includes(prior.type);
      if (!prior.expires || !['scheduled','pending','active'].includes(prior.status) || (!recurring&&credential)) {
        fail(400,'Confirm the deadline and record type before recording this event.');
      }
      const recordedOn=dated(body.recordedOn,today);
      if (!recordedOn || (prior.recordedOn && recordedOn<prior.recordedOn)) fail(400,'Check the date against the last recorded event.');
      const evidence=text(body.evidence,'Evidence reference',300,true);
      if(action==='submit') {
        if(prior.status==='pending') fail(409,'A submission is already pending.');
        value={...prior,status:'pending',recordedOn,evidence};
      } else {
        const expires=deadline(body.expires);
        if(body.confirm!=='yes'||(recurring?(!expires||expires<=prior.expires):!!expires)) {
          fail(400,'Confirm completion and verify the next deadline for a recurring record.');
        }
        const anchor=expires===prior.nextDue?prior.anchor:expires?Number(expires.slice(-2)):null;
        value={...prior,expires,anchor,recordedOn,evidence,status:recurring?(credential?'active':'scheduled'):'closed'};
      }
    }
    if (action === 'renew') {
      const expires = deadline(body.expires);
      if (prior.cadence!=='none'||!['insurance','license'].includes(prior.type)||!expires || !prior.expires || expires <= prior.expires || prior.status !== 'active') {
        fail(400, 'Choose a later expiration date for a license on file.');
      }
      value = { ...prior, expires, evidence: text(body.evidence, 'New evidence reference', 300, true) };
    }
    return { id: await write(value, prior, null, action === 'archive') };
  });
}
