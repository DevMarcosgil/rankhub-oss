// Exit / sale-readiness view: ONE owner screen that assembles the inputs a
// buyer or adviser will ask for from the three places RankHub already keeps
// them — the boardroom earnings bridge inputs (Books), the board register,
// and the business journey with its transition obligations. It stores
// nothing and computes no price: every figure is read through the same
// function the source surface uses, every section is labelled with its
// source, and every input with no underlying record is named as a gap
// instead of a zero dressed as data. The journey's deal calculator output
// is never reproduced here; the page links to it. Dark unless
// EXIT_READINESS=1.
import { config } from '../config.js';
import { directOwner } from '../launch/feature-panel.js';
import { profitAndLoss } from '../books/financials.js';
import { dollars } from '../books/charts.js';
import { boardMetrics, boardPeriod, localToday, trailingPeriod, earningsInputs } from './ros-boardroom-metrics.js';
import { readRegister, topics as registerTopics } from './ros-boardroom-register.js';
import { readJourney } from './business-journey.js';

export const EXIT_READINESS_ROOT = '/ros/grow/exit-readiness';
export const exitReadinessEnabled = () => config.exitReadiness === true;

const money = cents => cents == null ? '—' : (String(cents).startsWith('-') ? '−$' : '$') + dollars(cents).replace(/^-/, '');

// Earnings inputs exactly as the boardroom bridge reads them: the trailing
// 12-month window from trailingPeriod() and net income from the same Books
// profitAndLoss call earningsBridge() makes (accrual basis). The bridge's
// own results (EBITDA, normalized earnings) are NOT computed here — the
// adjustment amounts are owner-supplied on the boardroom page and are not
// stored, so they are listed as inputs to supply, never as figures.
async function earningsSection(scope, today, booksEnabled) {
  const source = 'Books · Boardroom earnings bridge';
  const period = boardPeriod({}, today);
  const metrics = await boardMetrics(scope, period, booksEnabled, today);
  const books = metrics.books;
  if (books.status === 'disabled') {
    return { source, status: 'disabled', net: null, gap: 'Books figures are not readable for this business, so no earnings inputs are shown.' };
  }
  if (books.status === 'setup') {
    return { source, status: 'setup', net: null, gap: 'Books is not set up for this business yet, so there are no earnings inputs to show.' };
  }
  if (books.status === 'outside') {
    return { source, status: 'outside', net: null, gap: 'Books coverage starts ' + books.start + ', after the current reporting period, so no earnings inputs are shown.' };
  }
  const trailing = trailingPeriod(books, period, today);
  if (!trailing.available) {
    return { source, status: 'partial', net: null, from: trailing.from, to: trailing.to,
      gap: 'Books coverage starts ' + books.start + ', which does not cover the full trailing 12 months (' +
        trailing.from + ' to ' + trailing.to + '), so no trailing earnings figure is shown.' };
  }
  const { net_income: net } = await profitAndLoss(scope, { from: trailing.from, to: trailing.to, basis: 'accrual' });
  return {
    source, status: 'ready', from: trailing.from, to: trailing.to, basis: 'accrual', net: String(net),
    adjustments: earningsInputs.map(([key, label]) => ({ key, label })),
  };
}

// Register readiness from the board register's own read: counts by record
// kind and, for diligence, which of the register's topics carry a record
// and which of those are verified — as readRegister() models them.
function registerSection(register) {
  const kinds = {};
  for (const kind of ['director', 'decision', 'meeting', 'filing', 'diligence']) {
    const items = register.items.filter(i => i.kind === kind);
    kinds[kind] = {
      total: items.length,
      pending: items.filter(i => i.pending).length,
      overdue: items.filter(i => i.late).length,
    };
  }
  const topics = registerTopics.map(t => {
    const items = register.items.filter(i => i.kind === 'diligence' && i.topic === t.key);
    return { key: t.key, title: t.title,
      status: items.some(i => i.state === 'verified') ? 'verified' : items.length ? 'recorded' : 'missing' };
  });
  return {
    source: 'Boardroom · Board register', total: register.items.length,
    overdue: register.overdue, dueSoon: register.soon, verified: register.readiness.verified,
    kinds, topics, missingTopics: topics.filter(t => t.status === 'missing').map(t => t.title),
  };
}

// Journey stage from business-journey's own read. The saved hire/deal
// scenario figures are deliberately not carried over — the journey page
// owns that math; this view shows stage and milestone progress only.
function journeySection(journey) {
  const source = 'Grow · Business journey';
  if (!journey) return { source, unavailable: true, started: false, current: null };
  const current = journey.stages.find(s => s.key === journey.current);
  return {
    source, started: journey.revision > 0, current: journey.current,
    title: current?.title ?? null, purpose: current?.purpose ?? null,
    stageDone: current?.done ?? 0, stageTotal: current?.total ?? 0,
    stages: journey.stages.map(s => ({ key: s.key, title: s.title, done: s.done, total: s.total })),
  };
}

// Open transition obligations from the journey read's own transition state
// (business_transition_entries, latest revision per entry). Amounts the
// entries may carry are not shown — titles, categories and dates only.
const openStates = ['Open', 'Disputed'];
function transitionSection(journey) {
  const source = 'Grow · Business journey transition';
  if (!journey) return { source, unavailable: true, recorded: 0, outstanding: 0, open: [] };
  const all = journey.transition?.obligation || [];
  return {
    source, recorded: all.length, outstanding: journey.transition?.outstanding ?? 0,
    open: all.filter(o => openStates.includes(o.state))
      .map(o => ({ id: o.id, title: o.title, type: o.type, lead: o.lead, due: o.due, state: o.state })),
  };
}

// Assemble the whole screen. booksEnabled mirrors the boardroom: Books
// figures are only read when the caller may open the Books reports.
export async function assembleExitReadiness(scope, { today = localToday(), booksEnabled = true } = {}) {
  const [earnings, registerRaw, journey] = await Promise.all([
    earningsSection(scope, today, booksEnabled),
    readRegister(scope, today),
    readJourney(scope).catch(() => null),
  ]);
  const register = registerSection(registerRaw);
  const journeyView = journeySection(journey);
  const transition = transitionSection(journey);

  const gaps = [];
  if (earnings.gap) gaps.push({ section: 'Earnings inputs', message: earnings.gap });
  if (!register.total) {
    gaps.push({ section: 'Board register', message: 'No board register records yet — no directors, decisions, filings or diligence items have been recorded.' });
  } else {
    for (const [kind, label] of [['director', 'directors'], ['decision', 'decisions'], ['filing', 'filings']]) {
      if (!register.kinds[kind].total) gaps.push({ section: 'Board register', message: 'No ' + label + ' recorded in the board register.' });
    }
    if (register.missingTopics.length) {
      gaps.push({ section: 'Diligence', message: 'No diligence record for: ' + register.missingTopics.join(', ') + '.' });
    }
  }
  if (journeyView.unavailable) {
    gaps.push({ section: 'Business journey', message: 'The business journey could not be read for this business.' });
    gaps.push({ section: 'Transition obligations', message: 'Transition obligations could not be read because the business journey could not be read.' });
  } else {
    if (!journeyView.started) {
      gaps.push({ section: 'Business journey', message: 'No business journey started — no stage or milestones have been recorded.' });
    }
    if (!transition.recorded) {
      gaps.push({ section: 'Transition obligations', message: 'No transition obligations recorded in the business journey.' });
    }
  }

  return {
    today, earnings, register, journey: journeyView, transition, gaps,
    links: {
      board: '/ros/grow/board?project=' + scope.projectId,
      journey: '/ros/grow/journey?project=' + scope.projectId,
      transition: '/ros/grow/journey?project=' + scope.projectId + '&work=obligation',
      grow: '/ros/grow?project=' + scope.projectId,
    },
  };
}

const guard = handler => async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store');
  if (!exitReadinessEnabled()) return reply.code(404).send({ error: 'Not found.' });
  if (!directOwner(req.auth)) return reply.code(403).send({ error: 'Only the workspace owner can open the exit readiness view.' });
  try {
    return await handler(req, reply, req.packScope);
  } catch (err) {
    if (err.crm && [400, 403, 404, 409].includes(err.statusCode)) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  }
};

export function registerExitReadiness(app, { page, routes }) {
  app.get(EXIT_READINESS_ROOT, guard(async (req, reply, scope) => {
    const view = await assembleExitReadiness(scope, { booksEnabled: req.canOpenRelated('/ros/money/1099') });
    return page(req, reply, 'ros/page-exit-readiness.ejs', { projectId: scope.projectId, view, money }, view, view.links.grow);
  }));
  routes.push('GET ' + EXIT_READINESS_ROOT);
}
