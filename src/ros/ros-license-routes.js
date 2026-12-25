import { ownerGrowShell } from './strategy-navigation.js';
import { industries,phases,types,cycles,planChecks,researchLinks } from './license-research.js';
import { states, references, levels, statuses } from './license-directory.js';

const root = '/ros/grow/licenses';
export function licenseOwner(auth) {
  return auth?.kind === 'session' && auth.user?.role === 'owner' && !auth.internal && !auth.support && !auth.impersonator;
}

// A private file download. No public feed tokens or evidence, notes, identifiers or personal data in the event body.
async function calendar(items, scope) {
  const { icsEscape, icsFold } = await import('../field/calendar.js');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RankHub//License reminders//EN', 'CALSCALE:GREGORIAN'];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  for (const item of items) {
    if (item.archived || !item.expires) continue;
    const name = icsEscape(item.state + ' · ' + item.title);
    lines.push('BEGIN:VEVENT', 'UID:license-' + scope.projectId + '-' + item.id + '@rankhub',
      'DTSTAMP:' + stamp, 'SEQUENCE:' + item.revision, 'CLASS:PRIVATE', 'TRANSP:TRANSPARENT',
      'DTSTART;VALUE=DATE:' + item.expires.replaceAll('-', ''), 'SUMMARY:' + name,
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-P' + item.days + 'D', 'DESCRIPTION:Check ' + name,
      'END:VALARM', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}

function ownerOnly(fn) {
  return async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    if (!licenseOwner(req.auth)) return reply.code(403).send({ error: 'Business owner sign-in required.' });
    if (!req.packScope?.projectId || !(req.body?.project ?? req.query?.project)) {
      return reply.code(400).send({ error: 'Choose a business first.' });
    }
    return fn(req, reply, req.packScope);
  };
}

export function registerLicenseCenter(app) {
  app.get('/ros/grow/licenses', ownerOnly(async (req, reply, scope) => {
    const { licenseRegister } = await import('./license-store.js');
    const projectId = scope.projectId;
    const data = await licenseRegister(scope, req.auth.workspace.timezone);
    const region = states.find(r => r.code === req.query.state);
    if (req.query.state && !region) return reply.code(400).send({ error: 'Unknown state.' });
    const {industry='contractor',phase='operate',city=''}=req.query;
    if(typeof industry!=='string'||!Object.hasOwn(industries,industry)||typeof phase!=='string'||!Object.hasOwn(phases,phase)||
        typeof city!=='string'||city.length>100||/[\u0000-\u001f]/.test(city)) return reply.code(400).send({error:'Check the industry, phase and location.'});
    const preview=region?planChecks(region,industry,phase,city.trim()||'City or county'):[];
    const model = { ...data, states, references, levels, statuses,types,cycles,industries,phases,industry,phase,city,
      preview,localLinks:researchLinks(region,city) };
    if (req.query.format === 'json') return model;
    return reply.view('ros/page-licenses.ejs', {
      ...model, projectId, region,added:/^\d{1,2}$/.test(req.query.added)?Number(req.query.added):null,
      selected: data.items.find(r => String(r.id) === req.query.edit && !r.archived),
      filter: ['archived','due','undated','open','recurring','filings','closed'].includes(req.query.filter) ? req.query.filter : 'open',
      showNew: req.query.new === '1',
      ...await ownerGrowShell(req, projectId, '/settings/apps'),
    });
  }));

  app.post('/ros/grow/licenses', ownerOnly(async (req, reply, scope) => {
    const { saveLicense } = await import('./license-store.js');
    try {
      const result = await saveLicense(scope, req.body || {}, req.auth.workspace.timezone);
      const focus = result.id ? '#license-' + result.id : '#register';
      const query = new URLSearchParams({ project: String(scope.projectId) });
      if (req.body.action === 'archive') query.set('filter', 'archived');
      if (req.body.action === 'start'||req.body.action==='plan') query.set('state', req.body.state);
      if(req.body.action==='plan') {
        for(const k of ['industry','phase','city']) query.set(k,req.body[k]);
        query.set('added',String(result.added));
      }
      return reply.redirect(root + '?' + query + focus, 303);
    } catch (err) {
      if (!err.crm || req.query.format === 'json') throw err;
      return reply.code(err.statusCode).type('text/plain; charset=utf-8').send(err.message + ' Go back to review your entry.');
    }
  }));

  app.get('/ros/grow/licenses/calendar.ics', ownerOnly(async (req, reply, scope) => {
    const { licenseRegister } = await import('./license-store.js');
    const data = await licenseRegister(scope, req.auth.workspace.timezone);
    return reply.type('text/calendar; charset=utf-8').header('Content-Disposition', 'attachment; filename="license-reminders.ics"')
      .send(await calendar(data.items, scope));
  }));

  app.get('/ros/grow/licenses/register.csv', ownerOnly(async (req, reply, scope) => {
    const { licenseRegister } = await import('./license-store.js');
    const { toCsv } = await import('../util/csv.js');
    const data = await licenseRegister(scope, req.auth.workspace.timezone);
    const columns = ['state','level','title','authority','status','expires','remindOn','alert','type','cadence','checked','recordedOn'].map(key => ({ key }));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="license-register.csv"')
      .send(toCsv(columns, data.items.filter(r => !r.archived)));
  }));

  return ['GET ' + root, 'POST ' + root, 'GET ' + root + '/calendar.ics', 'GET ' + root + '/register.csv'];
}
