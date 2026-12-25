// A planning exercise. A listing fee per unit is a reserve for listing and
// renewal. Payment processing is a sample assumption, not an account quote.
const usd = cents => '$'+(cents/100).toFixed(2);
export function shopNet(cents){
  if(!Number.isSafeInteger(cents)||cents<1||cents>100000) throw new TypeError('Invalid unit price.');
  return cents-20-25-Math.round(cents*0.065)-Math.round(cents*0.03);
}
const steps=[
  ['Choose a buyer','You have a weekend and $150 to test a worksheet for independent trades. Who needs it enough to pay?',
    'Narrow the buyer and the job the worksheet helps them finish.',[
      ['interviews','Interview five estimators','Allow $12 for thank-you cards. Find a repeated pain point.',1200,3,0,'Three people lose track of quote follow-ups. Test a dated call sheet.'],
      ['generic','Make a universal notebook','Free to research. Compete for broad searches.',0,0,0,'Broad demand exists, but it is hard to explain who this helps.']]],
  ['Plan the product','How will you make the pages original and useful?',
    'Use your own design, verify asset licenses and disclose AI use in the listing when required.',[
      ['original','Design a one-week workflow','Spend $8 on a small prototype. Build a call tracker and a worked example.',800,2,1,'The example gives buyers a reason to choose the worksheet.'],
      ['outsourced','Commission custom artwork','Spend $56 for licensed art in your original layout.',5600,0,2,'The page looks polished. Art alone does little to demonstrate how to use it.']]],
  ['Prepare the files','A tester uses A4. Another prints US Letter. Both want to know how the pages work.',
    'Preview at actual size and test content, filenames, forms, margins and supported file formats.',[
      ['proof','Print both sizes','Spend $10 on print proofs and label the two PDF files.',1000,1,3,'You caught clipped totals and used plain filenames. Fewer support requests follow.'],
      ['one','Release one tested size','Only offer US Letter, described accurately. Cost $3.',300,0,1,'An honest single-size product can work, but fewer buyers qualify.']]],
  ['Price the download','The sample shop reserves 20¢ per unit, 6.5% transaction fees and 3% + 25¢ processing.',
    'Estimate unit proceeds before buying traffic. Taxes, offsite ads and labor vary and are excluded.',[
      ['single','Charge $8','Aim for fewer, more profitable orders.',0,0,0,'At $8, one sale leaves '+usd(shopNet(800))+' before fixed costs.'],
      ['bargain','Charge $2','Lower the barrier and attract more visits.',0,0,0,'Each order leaves only '+usd(shopNet(200))+'. Flat fees take a bigger share.']]],
  ['Acquire the first visits','Test a title and cover image against an acquisition budget.',
    'Qualified visits and completed orders matter more than reach alone.',[
      ['search','Use a specific search phrase','Spend $8 testing a quote follow-up example.',800,2,0,'Buyers can see what changes after using the page.'],
      ['broad','Try broad ads','Spend $30 to reach a larger audience.',3000,0,0,'More visits arrived, with lower intent. Compare acquisition cost to unit proceeds.']]],
  ['Handle customer questions','Buyers are asking how to use the fillable fields on their phones.',
    'A product page can answer repeat questions and reduce the time each sale takes.',[
      ['faq','Write a short quick-start guide','Spend $6 testing the download on two readers.',600,0,2,'Better instructions lower support time per order.'],
      ['ignore','Keep the existing instructions','Handle each question individually at no extra cash cost.',0,0,0,'Repeated support takes owner time even if the cash ledger looks good.']]],
  ['Build a second offer','The first item has sales data. Choose what to improve next.',
    'A bundle should solve another step in the same customer’s workflow.',[
      ['pair','Add an estimate follow-up log','Spend $12. Offer a $12 two-part kit.',1200,1,1,'An adjacent worksheet raises order value. Visits convert at a slightly lower rate.'],
      ['new','Open a different category','Spend $24 prototyping a second audience at the same price.',2400,0,0,'A second audience needs its own evidence and support.']]],
  ['Decide whether to scale','The last week tests the economics of repeatable sales.',
    'Compare incremental proceeds to the incremental cost of promotion.',[
      ['repeat','Repeat a targeted campaign','Spend $9. Reuse the best thumbnail and change one search term.',900,1,0,'A controlled change makes the next experiment easier to interpret.'],
      ['spray','Test several ads at once','Spend $38 and reach many more visitors.',3800,0,0,'You cannot isolate which change drove orders. Check whether volume covered the spend.']]]
];
const start=seed=>({i:0,market:seed%7,cash:15000,receipts:0,cost:0,orders:0,visits:0,minutes:0,fit:0,quality:0,price:0});
function result(s){
  const profit=s.receipts-s.cost;
  const won=profit>=3000&&s.minutes<=120&&s.quality>=4&&s.orders>=8;
  return {won,score:Math.max(0,Math.min(100,Math.floor(Math.min(40,profit/75)+Math.min(20,s.orders*2.5)+Math.min(20,s.quality*5)+(s.minutes<=120?20:0)))),
    title:won?'A repeatable download':'Review the product economics',
    text:s.orders+' orders generated '+usd(s.receipts)+' after modeled per-order fees. You spent '+usd(s.cost)+' and used '+s.minutes+' minutes of support time.',
    lessons:['Calculate net proceeds before deciding what a visit is worth.','Test one change at a time. Count refunds, taxes, support and design labor in a real budget.']};
}
function view(s){
  const [heading,prompt,lesson,options]=steps[s.i]||['Shop close','Check the ledger before the next release.','Compare net earnings with owner time.',[]];
  return {round:Math.min(8,s.i+1),heading,prompt,lesson,
    goal:'Earn $30 after expenses on at least 8 orders, with quality 4+ and at most 120 support minutes.',
    progress:Math.round(s.i/8*100),
    metrics:[{label:'Cash',value:usd(s.cash)},{label:'Net earnings',value:usd(s.receipts-s.cost)},{label:'Orders',value:String(s.orders)},{label:'Support',value:s.minutes+' min'}],
    detail:[{label:'Product quality',value:s.quality+' / 8'},{label:'Visits',value:String(s.visits)},{label:'Spend',value:usd(s.cost)},{label:'Net per order',value:s.price?usd(shopNet(s.price)):'Unpriced'}],
    choices:options.map(([id,label,detail,cost])=>({id,label,detail,...(cost>s.cash?{disabled:'Exceeds the cash balance.'}:{})}))};
}
function act(s,choiceId){
  const pick=steps[s.i]?.[3].find(c=>c[0]===choiceId);
  if(!pick||pick[3]>s.cash)throw new RangeError('Choose an available option.');
  const [id,label,,cost,fit,quality,explanation]=pick;
  const n={...s,i:s.i+1,fit:s.fit+fit,quality:s.quality+quality,cost:s.cost+cost,cash:s.cash-cost};
  if(id==='bargain')n.price=200;
  if(id==='single')n.price=800;
  if(id==='pair')n.price=1200;
  let text=explanation;
  if(n.i>=5){
    const visits=60+n.market*3+({broad:130,search:30,repeat:50,spray:160}[id]||0);
    const basis=45+n.fit*48+n.quality*16+(n.price===200?110:n.price===1200?-45:0);
    const orders=Math.floor(visits*basis/10000);
    const proceeds=orders*shopNet(n.price);
    n.receipts+=proceeds;n.cash+=proceeds;n.visits+=visits;n.orders+=orders;
    n.minutes+=orders*(n.quality>=4?4:15);
    text+=' '+visits+' visits converted into '+orders+' orders worth '+usd(proceeds)+' after fees.';
  }
  return {state:n,feedback:{title:label,text,lesson:steps[s.i][2]}};
}
export const shop={id:'shop',title:'The printable shop',subtitle:'Take a digital product from a blank page to a tested listing.',skill:'Unit economics',unit:'Week',rounds:8,start,view,act,finish:result};
