import { computeFence, maxRuns } from '../../public/fence-math.js';
import { toCsv } from '../util/csv.js';

const object = (properties,required=Object.keys(properties)) =>
  ({ type:'object', properties, required, additionalProperties:false });
const distance = (minimum,maximum,description) =>
  ({ type:'number', minimum, maximum, description:description+' Up to three decimal places in the plan unit.' });
const price = description => ({ type:'integer', minimum:0, maximum:1000000, description });
const runFields = {
  label:{ type:'string', maxLength:48, pattern:'^[^\\u0000-\\u001f\\u007f-\\u009f]*$', description:'Plain text, defaults to Run N.' },
  length:distance(0.001,10000,'Gross run length including the gate.'),
  gateWidth:distance(0,10000,'One clear opening per run. Zero or omitted means no gate.'),
  gateOffset:distance(0,10000,'Distance to the start of the opening. Defaults to zero. The gate must fit.'),
  joinPrevious:{ type:'boolean', description:'Share a post with the previous run. Defaults to false. Never true on the first run.' },
};
const list = items => ({ type:'array', minItems:1, maxItems:maxRuns, items });
export const fencePlanSchema = object({
  unit:{ type:'string', enum:['ft','m'], description:'Use feet or meters for all lengths and labor rates.' },
  panelWidth:distance(0.1,100,'Effective installed width between posts.'),
  wastePct:{ type:'integer', minimum:0, maximum:50, description:'Extra panels as a whole percentage, rounded up once. Defaults to zero.' },
  closed:{ type:'boolean', description:'Share last post with first. Requires three or more joined sides forming a possible loop. Defaults to false.' },
  runs:list(object(runFields,['length'])),
  prices:object({
    panelCents:price('USD cents per panel including spares.'),
    postCents:price('USD cents per post, including any footing allowance.'),
    gateCents:price('USD cents per gate including hardware, excluding posts.'),
    laborCents:price('USD cents per gross foot or meter, including openings.'),
  }),
},['unit','panelWidth','runs']);

const integer = { type:'integer', minimum:0 };
const length = { type:'number', minimum:0 };
const cut = { ...length, description:'Width of one partial panel on this side, in the plan unit. Zero for no cut.' };
const counts = { panels:integer, gates:integer, posts:integer, sharedPosts:integer, fenceLength:length, offcut:length };
export const fenceResultSchema = object({
  plan:fencePlanSchema,
  runs:list(object({ ...runFields, ...counts, leftPanels:integer, rightPanels:integer, leftCut:cut, rightCut:cut })),
  totals:object({ ...counts, grossLength:length, gateLength:length, sparePanels:integer, orderPanels:integer }),
  costs:{
    ...object({ panelsCents:integer, postsCents:integer, gatesCents:integer,
      materialsCents:integer, laborCents:integer, totalCents:integer }),
    type:['object','null'], description:'USD cents or null when no prices were entered. Includes panels, posts, gates and labor before taxes.',
  },
});

export function fenceTakeoff(plan) {
  try {
    return computeFence(plan);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw Object.assign(error,{ statusCode:400, crm:true });
  }
}

// Keep all money columns in cents. Blank cells indicate an unpriced plan.
export function fenceCsv({ plan, runs, totals, costs }) {
  const { unit, prices } = plan;
  const columns = ['Type','Label','Unit','Quantity','Gate width','Gate start','Fence length','Panels before gate',
    'Panels after gate','Panels','Offcut','Gates','Shared posts','New posts','Unit cents','Extended cents','Cut width before gate','Cut width after gate'];
  const rows = runs.map(r => ['Run',r.label,unit,r.length,r.gateWidth,r.gateOffset,r.fenceLength,
    r.leftPanels,r.rightPanels,r.panels,r.offcut,r.gates,r.sharedPosts,r.posts,'','',r.leftCut,r.rightCut]);
  rows.push(['Layout',plan.closed ? 'Closed' : 'Open',unit,totals.grossLength,totals.gateLength,'',
    totals.fenceLength,'','',totals.panels,totals.offcut,totals.gates,totals.sharedPosts,totals.posts]);
  function line(label, measure, quantity, rate, cost) {
    const row = ['Estimate',label,measure,quantity];
    row[14] = rate;
    row[15] = cost;
    rows.push(row);
  }
  line('Panel width',unit,plan.panelWidth);
  line('Spare allowance','%',plan.wastePct);
  line('Spare panels','each',totals.sparePanels);
  line('Panels including spares','each',totals.orderPanels,prices?.panelCents,costs?.panelsCents);
  line('Posts','each',totals.posts,prices?.postCents,costs?.postsCents);
  line('Gate kits','each',totals.gates,prices?.gateCents,costs?.gatesCents);
  line('Materials','USD',null,null,costs?.materialsCents);
  line('Labor',unit,totals.grossLength,prices?.laborCents,costs?.laborCents);
  line('Total before tax','USD',null,null,costs?.totalCents);
  return toCsv(columns.map((label,key) => ({ label,key })),rows);
}
