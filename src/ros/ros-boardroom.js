// Native, private owner board. No external shares or automatic filing.
import { readinessCards } from './strategy-readiness.js';
import { directOwner } from '../launch/feature-panel.js';
import { randomUUID } from 'node:crypto';
import { dollars } from '../books/charts.js';
import { earningsBridge, earningsInputs, trailingPeriod, boardMetrics, boardPeriod, localToday } from './ros-boardroom-metrics.js';
import { readRegister, addItem, updateItem, calendar } from './ros-boardroom-register.js';

const root = '/ros/grow/board';
// Use only server-defined questions and fresh counts for an agenda draft.
// No applicant, worker, financial or supplier records enter the proposed text.
const agendaTopics = {
  skills: ['Confirm qualified coverage before assigning work', 'Which assignments need supervision, renewal or a second trained worker?'],
  fleet: ['Protect service capacity during maintenance', 'Can we move work to a ready unit or reschedule it within customer commitments?'],
  supply: ['Protect booked work from supply delays', 'Which receipts must be confirmed before taking on more jobs? Compare lead times and the cash needed for a substitute.'],
};
const query = (project, { from, to, basis, compare }) => new URLSearchParams({ project, from, to, basis, compare }).toString();
const money = cents => cents == null ? '—' : (String(cents).startsWith('-') ? '−$' : '$') + dollars(cents).replace(/^-/, '');
const adjustment = value => dollars(value).replaceAll(',', '');
const percent = n => n == null ? '—' : n.toFixed(1) + '%';
const guard = handler => async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store');
  if (!directOwner(req.auth)) {
    return reply.code(403).send({ error: 'Only the workspace owner can open the board.' });
  }
  try {
    return await handler(req, reply, req.packScope);
  } catch (err) {
    if (err.crm && [400, 403, 404, 409].includes(err.statusCode)) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  }
};

export function registerBoardRoom(app, { page, routes }) {
  const report = guard(async (req, reply, scope) => {
    if (req.method === 'POST' && req.body?.project == null) return reply.code(400).send({ error: 'Choose a business.' });
    const projectId = scope.projectId;
    const today = localToday();
    const period = boardPeriod(req.query, today);
    const [metrics, register] = await Promise.all([
      boardMetrics(scope, period, req.canOpenRelated('/ros/money/1099'), today), readRegister(scope, today),
    ]);
    const trailing = trailingPeriod(metrics.books, period, today);
    const bridge = req.method === 'POST' ? await earningsBridge(scope, trailing, req.body) : null;
    const view = { project_id: projectId, today, period, trailing, bridge, ...metrics, ...register };
    const risks = req.query.format==='json' ? [] : await readinessCards(req);
    const selected = req.method==='GET' && risks.find(r=>r.track===req.query.agenda);
    const agenda = selected ? {
      title:agendaTopics[selected.track][0],
      note:'Operating review · '+today+'\n'+selected.message+'\n'+agendaTopics[selected.track][1],
    } : null;
    return page(req, reply, 'ros/page-boardroom.ejs', {
      projectId, view, risks, agenda, money, percent, adjustment, earningsInputs, newKey: randomUUID, boardQuery: query(projectId, period),
    }, view, '/ros/grow/journey?project=' + projectId);
  });
  app.get('/ros/grow/board', report);
  app.post('/ros/grow/board', report);
  app.get('/ros/grow/board/calendar.ics', guard(async (_req, reply, scope) =>
    reply.header('Content-Disposition', 'attachment; filename="board-' + scope.projectId + '.ics"')
      .type('text/calendar; charset=utf-8').send(await calendar(scope))));
  const save = guard(async (req, reply, scope) => {
    if (req.body?.project == null) return reply.code(400).send({ error: 'Choose a business.' });
    const period = boardPeriod(req.query);
    const id = req.params.id ? await updateItem(scope, req.params.id, req.body) : await addItem(scope, req.body);
    const location = root + '?' + query(scope.projectId, period) + '#board-item-' + id;
    if (req.query.format === 'json') return { location };
    return reply.code(303).header('location', location).send();
  });
  app.post('/ros/grow/board/items', save);
  app.post('/ros/grow/board/items/:id', save);
  routes.push('GET ' + root, 'POST ' + root, 'GET ' + root + '/calendar.ics', 'POST ' + root + '/items', 'POST ' + root + '/items/:id');
}
