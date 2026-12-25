// Link to the same owner-only tools the request can open. Never pass employee,
// vehicle or supplier records into the strategy template or plan export.
import { directOwner } from '../launch/feature-panel.js';
import { readTrainingSummary } from './training-matrix.js';
import { readFleetReadiness } from './fleet-care.js';
import { readStockSummary } from './stock-room.js';

export function resourceTools(req) {
  const s = req.packScope;
  if (!directOwner(req.auth) || !s?.canManageTeam || ['own','assigned'].includes(req.ros?.role?.jobScope) ||
      (req.ros && req.ros.access?.grow !== 'full')) return [];
  return [
    ['skills','hiring','Training and credentials'],
    ['fleet','fleet','Fleet readiness'],
    ['supply','stock','Stock room'],
  ].filter(([,key]) => (key === 'fleet' || (s.canMoney && req.ros?.role?.costData !== false)) &&
    req.canOpenRelated?.('/ros/grow/' + key)).map(([track,key,title]) => ({
      track, title, href:'/ros/grow/'+key+'?project='+s.projectId+(key==='hiring'?'#training':''),
    }));
}

const compact = parts => parts.filter(Boolean).join(' · ');
const countLabel = (n,label,plural=label+'s') => n ? n+' '+(n===1?label:plural) : '';

export async function readinessCards(req, view) {
  const s = req.packScope;
  return Promise.all(resourceTools(req).map(async tool => {
    const { track } = tool;
    let message, alert, step;
    if (track === 'skills') {
      const t = await readTrainingSummary(s);
      message = t.workers ? compact([
        t.ready+' of '+t.workers+' ready',t.unassessed && t.unassessed+' unassessed',
        t.workers>t.unassessed && t.missingBackup+' without a qualified backup',
        t.missingCredentials && t.missingCredentials+' missing credentials',t.dueSoon && t.dueSoon+' due soon',
        t.expired && t.expired+' expired',countLabel(t.overdueGoals,'overdue goal'),
        t.missingSkills && t.missingSkills+' with skill gaps',
      ]) : 'Add your first worker and check role requirements.';
      alert = !!(t.unassessed || t.overdueGoals || t.missingBackup || t.expired || t.missingCredentials || t.missingSkills || t.dueSoon);
      step = t.expired || t.missingCredentials || t.dueSoon ? 2 : t.missingBackup ? 3 : 1;
    } else if (track === 'fleet') {
      const items = Object.values(await readFleetReadiness(s));
      const count = status => items.filter(i => i.status === status).length;
      const noPlan = items.filter(i=>!i.hasPlan).length;
      message = items.length ? compact([
        countLabel(items.length,'unit'),count('blocked') && count('blocked')+' unavailable',
        count('overdue') && count('overdue')+' overdue',count('due') && count('due')+' due soon',
        noPlan && noPlan+' without a service plan',count('ready') && count('ready')+' ready',
      ]) : 'Add a vehicle or equipment and set service intervals.';
      alert = !!(noPlan || count('blocked') || count('overdue') || count('due'));
      step = count('blocked') ? 1 : 2;
    } else {
      const stock = await readStockSummary(s);
      message = stock.items ? compact([
        countLabel(stock.items,'supply tracked','supplies tracked'),countLabel(stock.shortages,'shortage'),
        countLabel(stock.suggestions,'reorder suggestion'),countLabel(stock.openOrders,'open order'),
        countLabel(stock.lateOrders,'late delivery','late deliveries'),
      ]) : 'Count supplies and set reorder rules.';
      alert = !!(stock.lateOrders || stock.shortages || stock.suggestions);
      step = stock.shortages ? 3 : 2;
    }
    if (!view) return { ...tool, alert, message };
    const preferred = track+'-'+step;
    const plays = view.tracks.find(t=>t.key===track).plays;
    const unlocked = p => view.available.includes(p.id);
    const play = plays.find(p=>p.id===preferred && unlocked(p)) ||
      plays.find(p=>unlocked(p) && !view.earned.includes(p.id)) || plays[0];
    return { ...tool, alert, message, play };
  }));
}
