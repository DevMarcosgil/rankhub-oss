import { fail } from '../../crm/store.js';

// Prompts stay in the JSON representation for people working through MCP.
// Downloaded answers stay in the learner's copy of the worksheet.
const questions={
  freeze:'How many emergency slots would you reserve when the forecast changes?',
  offers:'What would change your recommendation to a seller with a firm moving date?',
  hire:'How many billable hours would a new hire need to free up to cover payroll?',
  bids:'Which unexpected cost could turn your next profitable bid into a loss?',
  comps:'Which comparable sale needs a second look before you rely on its price?',
  clicks:'How would you check whether two ads are claiming the same sale?',
  permits:'Which approval needs to arrive before you schedule a crew?',
  chain:'Which closing would you check first if a lender asked for more time?',
  board:'What evidence would persuade you to change your vote on expansion?',
  shelf:'Which part is most likely to delay a job, and when should you order it?',
  staging:'Which repair would you prioritize with one day left before photos?',
  rescue:'How would you confirm a customer’s problem was actually resolved?',
  renewals:'How many service visits can you promise before you run out of crew hours?',
  vacancy:'How many empty days would erase the benefit of increasing rent?',
  exit:'Which claim about the business would be hardest to prove to a buyer?',
};

export function debriefFor(game,revision){
  return {
    href:game.href+'&download=debrief&revision='+revision,
    prompts:[
      {id:'decision',text:questions[game.id]},
      {id:'evidence',text:'What number would you verify first? Which result would change your decision?'},
      {id:'review',text:'What will you try next, who will own it and when will you check the result?'},
    ],
  };
}

export async function sendDebrief(reply,game,revision){
  if(!game?.debrief || String(game.revision)!==revision)
    fail(409,'Open the latest finished case to download its debrief.');
  const { renderDebrief }=await import('./debrief-pdf.js');
  return reply.header('Content-Disposition','attachment; filename="rankhub-'+game.id+'-run-'+game.sessions+'.pdf"')
    .header('Cache-Control','private, no-store').type('application/pdf').send(await renderDebrief(game));
}
