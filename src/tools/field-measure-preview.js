// The report preview page of a job (Roofr parity lane G, RX-w7-25..27, 29): one tile per report on the left, the selected report
// (or the Summary of the finished ones) on the right, the versions of that report, and a Proposal button that starts with a
// template picker. Called by src/tools/field-roofr.js when the measure page is opened with ?preview=1; reads only.
import * as measure from '../field/measure.js';
import * as templates from '../field/templates.js';
import { previewTiles, summaryTotals, versionChain, mapsUrl, pitchRows, typeOfMeasure, MEASURE_TYPES } from '../field/measure-pages.js';
import { TOTAL_LABEL } from '../field/pdf.js';

// s = scope, pid = project id, job = { id, job_code, address, lat, lng, customer_name }, measures = measure.listMeasures(), current
// = measure.readMeasure() or null, wantSummary = the Summary tile was picked.
export async function previewExtra(s, pid, { job, measures: all, current, wantSummary }) {
  const measures = all.filter((m) => m.source !== 'plan'); // a plan takeoff has no roof report: no tile, no PDF, not in the Summary
  const finals = measures.filter((m) => m.status === 'final');
  const summaryOk = finals.length >= 2;
  const useSummary = !!(wantSummary && summaryOk);
  let summary = null;
  if (useSummary) {
    const full = await Promise.all(finals.map((m) => measure.readMeasure(s, m.id)));
    summary = summaryTotals(full);
  }
  const base = `/field/measure?project=${pid}&job=${job.id}`;
  const tiles = previewTiles(measures, { measure: current?.id, summary: useSummary }).map((t) => ({ ...t, href: t.kind === 'summary' ? `${base}&preview=1&summary=1` : `${base}&measure=${t.id}&preview=1` }));
  let tpl = [];
  try { tpl = (await templates.listProposalTemplates(s, { active: true })).map((t) => ({ id: t.id, name: t.name, roof_kind: t.roof_kind })); } catch { tpl = []; }
  return {
    job, pid, tiles, use_summary: useSummary, summary, measure: current,
    type_label: current ? MEASURE_TYPES[typeOfMeasure({ source: current.source, image_scaled: current.image_scale != null })] : '',
    versions: current ? versionChain(measures, current.id).map((v) => ({ ...v, href: `${base}&measure=${v.id}&preview=1` })) : [],
    pitch_rows: current ? pitchRows(current.facets) : [],
    maps_url: mapsUrl({ lat: job.lat, lng: job.lng, address: job.address }),
    templates: tpl, labels: TOTAL_LABEL,
    urls: current ? { pdf: `/field/measure/${current.id}.pdf?project=${pid}`, csv: `/field/measure/${current.id}.csv?project=${pid}`, edit: `${base}&measure=${current.id}` } : null,
    back: `/field/measure?project=${pid}`,
  };
}
