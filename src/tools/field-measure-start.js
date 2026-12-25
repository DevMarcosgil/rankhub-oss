// App View starts with the job and surface. Geometry stays in the existing editors.
import { listJobs, readJob } from '../field/store.js';
import { listAllMeasures } from '../field/measure.js';
import { listDocuments } from '../field/documents.js';
import { listEstimates } from '../field/estimating.js';
import { permFlags } from '../field/team.js';
import { sourceFor } from '../field/imagery-sources.js';

export const SKETCH_TARGETS = {
  floor: 'Rooms & floors', exterior: 'Exterior walls & openings',
  claim: 'Insurance estimate', gla: 'Living area report', roofSketch: 'Roof estimate',
};

export function estimateDestination(target, measureId) {
  if (!Object.hasOwn(SKETCH_TARGETS, target)) return {};
  if (target === 'claim') return { tab: 'estimate' };
  if (target === 'roofSketch') {
    const dest = { tab: 'estimate', add_area: 'roof' };
    if (Number.isSafeInteger(Number(measureId)) && Number(measureId) > 0) dest.from_measure = String(Number(measureId));
    return dest;
  }
  const kind = target === 'exterior' ? 'exterior' : 'floor';
  const link = { tab: 'sketch', kind };
  if (target === 'gla') link.purpose = 'gla';
  return link;
}

export async function startMeasurement(scope, query, jobId) {
  const perms = await permFlags(scope);
  const step = !jobId ? (query.step === 'jobs' ? 'jobs' : 'home')
    : ['roof', 'plan', ...Object.keys(SKETCH_TARGETS)].includes(query.step) ? query.step : 'scope';
  const x = { step, perms, targets: SKETCH_TARGETS, job: null };
  if (step === 'home') {
    x.recent = (await listAllMeasures(scope, {})).slice(0, 6);
  } else if (step === 'jobs') {
    x.search = String(query.search || '').slice(0, 120);
    x.jobs = (await listJobs(scope, { search: x.search })).slice(0, 50);
  } else {
    const { job } = await readJob(scope, jobId);
    x.job = { id: job.id, job_code: job.job_code, customer_name: job.customer_name, address: job.address };
    if (step === 'roof') x.autoAvailable = job.lat != null && job.lng != null && !!sourceFor(Number(job.lng), Number(job.lat))?.lidar;
    if (step === 'plan' && perms.documents_view) x.pdfs = (await listDocuments(scope, { job_id: jobId })).filter(d => d.mime === 'application/pdf').map(d => ({ id: d.id, name: d.name }));
    if (Object.hasOwn(SKETCH_TARGETS, step)) {
      x.estimates = (await listEstimates(scope, { job_id: jobId })).map(e => ({ id: e.id, name: e.name, status: e.status }));
      x.destination = estimateDestination(step, query.from_measure);
    }
  }
  return { view: 'ros-measure-start', state: 'ok', extra: x };
}
