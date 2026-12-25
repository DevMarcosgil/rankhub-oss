// One calculation for browser, form post, API, MCP and imported plans. Lengths
// use thousandths of the selected unit until display. Money stays in cents.
export const maxRuns = 24;
export const maxFileBytes = 32768;
export const priceNames = ['panel','post','gate','labor'];
const isText = value => typeof value === 'string';
function check(valid, message) {
  if (!valid) throw new RangeError(message);
}
function shape(item, keys, name) {
  check(item && typeof item === 'object' && !Array.isArray(item) &&
    Object.keys(item).every(k => keys.includes(k)), 'Use only supported fields for ' + name + '.');
}
function flag(value, name) {
  if (value === undefined) return false;
  check(typeof value === 'boolean', name + ' must be true or false.');
  return value;
}
function measure(value, name, min=0, max=10000) {
  check(typeof value === 'number' && value >= min && value <= max && Math.round(value*1000)/1000 === value,
    name + ' must be between ' + min + ' and ' + max + ' with at most three decimal places.');
  return Math.round(value*1000);
}

export function computeFence(input) {
  shape(input, ['unit','panelWidth','wastePct','closed','runs','prices'], 'a fence plan');
  const { unit, panelWidth, wastePct=0, prices } = input;
  check(unit === 'ft' || unit === 'm', 'Choose feet or meters.');
  const width = measure(panelWidth,'Panel width',0.1,100);
  check(Number.isInteger(wastePct) && wastePct >= 0 && wastePct <= 50, 'Use a whole spare percentage from 0 to 50.');
  const closed = flag(input.closed,'Closing the loop');
  check(Array.isArray(input.runs) && input.runs.length && input.runs.length <= maxRuns,
    'Enter 1 to ' + maxRuns + ' measured runs.');
  const plan = { unit, panelWidth, wastePct, closed, runs:[] };
  let gross = 0, longest = 0, gateTotal = 0;
  const totals = { panels:0, gates:0, posts:0, sharedPosts:0 };
  const runs = Array.from(input.runs, (run,index) => {
    const name = 'Run ' + (index+1);
    shape(run,['label','length','gateWidth','gateOffset','joinPrevious'],name);
    const { label='', length, gateWidth=0, gateOffset=0 } = run;
    check(isText(label) && label.length <= 48 && !/[\x00-\x1F\x7F-\x9F]/.test(label),
      name + ' needs a single-line label up to 48 characters.');
    const joinPrevious = flag(run.joinPrevious,name + ' join');
    check(index || !joinPrevious, 'The first run cannot share a post with a previous run.');
    const distance = measure(length,name + ' length',0.001);
    const gate = measure(gateWidth,name + ' gate width');
    const offset = measure(gateOffset,name + ' gate start');
    check(gate || !offset, name + ' needs a gate width to use a gate start.');
    check(offset+gate <= distance, name + ' gate extends past the end of the run.');
    const data = { label:label.trim() || name, length, gateWidth, gateOffset, joinPrevious };
    plan.runs.push(data);
    longest = Math.max(longest,distance);
    gross += distance;
    gateTotal += gate;
    // Cut independently on both sides. A gate alone still needs two posts.
    const left = gate ? offset : distance;
    const right = gate ? distance - gate - offset : 0;
    const leftPanels = Math.ceil(left/width);
    const rightPanels = Math.ceil(right/width);
    const leftCut = (left % width)/1000;
    const rightCut = (right % width)/1000;
    const gates = Number(gate > 0);
    const panels = leftPanels + rightPanels;
    const sharedPosts = Number(joinPrevious) + Number(closed && index === input.runs.length-1);
    const posts = panels + gates + 1 - sharedPosts;
    totals.panels += panels;
    totals.posts += posts;
    totals.gates += gates;
    totals.sharedPosts += sharedPosts;
    return { ...data, leftPanels, rightPanels, leftCut, rightCut, panels, gates, posts, sharedPosts,
      fenceLength:(distance-gate)/1000, offcut:(panels*width-distance+gate)/1000 };
  });
  if (closed) {
    check(runs.length >= 3 && runs.slice(1).every(run => run.joinPrevious),
      'To close the loop, join at least three consecutive runs.');
    check(longest*2 < gross, 'To close the loop, the longest side must be shorter than the other sides combined.');
  }
  totals.grossLength = gross/1000;
  totals.gateLength = gateTotal/1000;
  totals.fenceLength = (gross-gateTotal)/1000;
  totals.offcut = (totals.panels*width-gross+gateTotal)/1000;
  totals.sparePanels = Math.ceil(totals.panels*wastePct/100);
  totals.orderPanels = totals.panels + totals.sparePanels;
  let costs = null;
  if (prices !== undefined) {
    shape(prices, priceNames.map(k => k+'Cents'), 'unit prices');
    plan.prices = {};
    for (const name of priceNames) {
      const key = name + 'Cents';
      const cents = prices[key];
      check(Number.isInteger(cents) && cents >= 0 && cents <= 1000000,
        'Enter a ' + name + ' price from 0 to 1,000,000 cents.');
      plan.prices[key] = cents;
    }
    // The upper bounds keep every multiplication within safe integers.
    const panelsCents = totals.orderPanels * prices.panelCents;
    const postsCents = totals.posts * prices.postCents;
    const gatesCents = totals.gates * prices.gateCents;
    const materialsCents = panelsCents + postsCents + gatesCents;
    const laborCents = Math.floor((gross*prices.laborCents + 500)/1000);
    costs = { panelsCents, postsCents, gatesCents, materialsCents, laborCents, totalCents:materialsCents+laborCents };
  }
  return { plan, runs, totals, costs };
}

export function readFenceFile(text) {
  check(isText(text) && text.length <= maxFileBytes && new TextEncoder().encode(text).length <= maxFileBytes,
    'Choose a fence plan up to 32 KB.');
  let plan;
  try { plan = JSON.parse(text); } catch { throw new RangeError('Choose a saved fence plan in JSON format.'); }
  return computeFence(plan);
}

export function runCount(fields) {
  check(/^\d{1,2}$/.test(fields.count) && fields.count >= 1 && fields.count <= maxRuns,
    'Enter 1 to ' + maxRuns + ' measured runs.');
  return Number(fields.count);
}

export function readFenceForm(fields) {
  const checked = key => {
    check(fields[key] === undefined || fields[key] === '1', 'Invalid checkbox value.');
    return fields[key] === '1';
  };
  const decimal = (key,optional=false) => {
    const value = fields[key];
    if (optional && (value === undefined || value === '')) return 0;
    return isText(value) && /^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(value) ? Number(value) : NaN;
  };
  const plan = {
    unit:fields.unit, panelWidth:decimal('panelWidth'), wastePct:decimal('wastePct'), closed:checked('closed'),
    runs:Array.from({length:runCount(fields)},(_,i)=>({
      label:fields['label_'+i], length:decimal('length_'+i),
      gateWidth:decimal('gateWidth_'+i,true), gateOffset:decimal('gateOffset_'+i,true),
      joinPrevious:checked('joinPrevious_'+i),
    })),
  };
  if (priceNames.some(key => fields[key] !== undefined && fields[key] !== '')) {
    plan.prices = {};
    for (const key of priceNames) {
      const value = fields[key];
      check(isText(value) && /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value) && Number(value) <= 10000,
        'Fill all four prices from $0 to $10,000 with up to two decimals, or leave all four blank.');
      const [whole,fraction=''] = value.split('.');
      plan.prices[key+'Cents'] = Number(whole)*100 + Number(fraction.padEnd(2,'0'));
    }
  }
  return computeFence(plan);
}

const dollars = new Intl.NumberFormat('en-US',{ style:'currency',currency:'USD' });
export const formatCents = cents => cents == null ? '—' : dollars.format(cents/100);

// All strips use the same scale. The text gives the exact dimensions even
// when one opening is too narrow to show on a small screen.
export function fenceSketch({ plan, runs }) {
  const scale = 308 / Math.max(...runs.map(run => run.length));
  const dim = quantity => quantity + ' ' + plan.unit;
  const cut = (count,partial) => {
    const full = count - Number(partial > 0);
    const pieces = [];
    if (full) pieces.push(full + ' full');
    if (partial) pieces.push('1 at ' + dim(partial));
    return pieces.join(' + ') || 'no panels';
  };
  return runs.map((run,i) => {
    const { gates, gateWidth, gateOffset, length, label, posts, sharedPosts } = run;
    const left = cut(run.leftPanels,run.leftCut);
    const right = cut(run.rightPanels,run.rightCut);
    return {
      label:(i+1) + '. ' + label, length:dim(length),
      end:6+length*scale, gateStart:6+gateOffset*scale, gateEnd:6+(gateOffset+gateWidth)*scale,
      segments:gates ? left + ' → ' + dim(gateWidth) + ' gate at ' + dim(gateOffset) + ' → ' + right : left,
      detail:posts + (posts === 1 ? ' new post · ' : ' new posts · ') + sharedPosts + ' shared · ' + dim(run.offcut) + ' offcut',
    };
  });
}
