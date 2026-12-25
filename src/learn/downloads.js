import { readFile } from 'node:fs/promises';
import { fail } from '../crm/store.js';
import { toCsv } from '../util/csv.js';
import { zipStore } from '../util/zip-store.js';
import { fieldEdition } from './field-download.js';

export const workbookTitles = Object.freeze({
  runway: 'Household Runway',
  agency: 'From Search to Sale',
  dispatch: 'The Crew Schedule',
  districts: 'Market Entry',
  roof: 'The Roofing Bid',
  studio: 'From Solo to Sale',
  realty: 'Market Turnover',
  shop: 'The Workbook Shop',
});

const topics = {
  agency: 'Trace local search leads through to paid work and margin.',
  dispatch: 'Schedule crews and stock around vehicle downtime.',
  districts: 'Test the cost of opening a new territory.',
  runway: 'Compare recurring income with monthly expenses.',
  roof: 'Price a roofing job and check what happens to the margin.',
  studio: 'Test a first hire and plan a handover.',
  realty: 'Compare neighborhood turnover and brokerage reach.',
  shop: 'Price a digital download and test an Etsy listing.',
};

const catalogue = Object.entries(workbookTitles);
const bundle = 'play-learn-workbooks.zip';
const guide = `Play & Learn | Eight practice workbooks

Choose a question to explore
${catalogue.map(([id,title]) => title + ' (' + id + ')\n  ' + topics[id]).join('\n')}

Getting started
1. Extract the ZIP into a folder and keep the originals blank.
2. Choose ONE size per exercise. Both sizes contain the same six pages.
   Files ending in -letter.pdf fit US Letter paper (8.5 x 11 inches).
   Files ending in -a4.pdf fit A4 paper (210 x 297 mm).
   For example, open roof-a4.pdf to price a roofing job on A4.
3. Print at actual size or open the file in a PDF reader that supports forms.
   Save a copy, fill one field, then reopen your copy to check it saved.
   If a browser preview loses your answers, try a desktop PDF reader.

Try a 30-minute practice session
Read the fictional case on page 2. Work through pages 3 and 4 with a
calculator. The fields store your answers and calculations are manual.
Use page 5 to record a decision, who will act and when to review it.
Compare your reasoning with page 6. Then change one assumption and decide
what would make you reverse your choice.

Examples use US dollars. Keep real client and account details out of your
practice files. Check current local facts and fees before making decisions.
`;

const seller = `Etsy listing draft | Owner review required

Suggested title
Eight Fillable PDF Workbooks for Budgeting, Pricing and Business Decisions

Suggested description
Would you hire someone now or keep working solo? What would a cost overrun
do to your bid? Try one fictional case at a time, do the math and record
the decision you would make. Each workbook includes two worksheets, a
decision log and a worked answer key.

${catalogue.map(([id,title]) => '- ' + title + ' | ' + topics[id]).join('\n')}

Digital download only. No physical item will ship. One ZIP contains a
quick-start text file and eight six-page workbooks in two paper sizes.
You get 48 distinct pages, supplied as 16 PDFs in US Letter and A4.
Unzip the folder and choose your size. Print at actual size or type into
a copy in a PDF reader that supports forms. Bring a calculator for manual
calculations. The English-language cases use US dollars. No app account
is needed. These exercises are for practice and offer no income guarantee.

AI disclosure
AI was used to write the practice scenarios, worksheets and answer keys
and to help design the PDF layouts.

End of buyer copy

Seller checklist before publishing
[ ] Confirm your own original design contribution and retain your source
    work, including your original prompts where applicable. If you did
    not create or design this product yourself, do not list this bundle.
[ ] Verify commercial rights to distribute all text, designs, typefaces
    and other assets. Resolve any branding or trademark concerns first.
    Set clear buyer usage terms consistent with those rights.
[ ] Keep an accurate AI disclosure in the listing description. Describe
    your actual contribution accurately and review the current rules.
[ ] Recalculate every answer, check local assumptions, fees and language,
    and inspect the saved fields and print margins in both paper sizes.
    Make original preview images using the finished files.
[ ] Price for listing and renewal fees, transaction fees, payment
    processing, applicable advertising, taxes and support time. Verify
    current charges for your location. Model a month with no sales.
[ ] Choose Digital files and instant download. Check the buyer-visible
    filename and the contents of ${bundle}. Etsy currently allows
    up to five files of 20 MB each. Use just the approved customer ZIP.
    Keep this draft, learner reports and personal details out of it.
[ ] Confirm the final description, usage terms, customer support contact
    and price before publishing. This draft has not been posted.

Review the live policies before listing
https://help.etsy.com/hc/en-us/articles/115015628347-How-to-Manage-Your-Digital-Listings
https://www.etsy.com/legal/creativity/
https://www.etsy.com/legal/fees/
`;

const columns = [
  'Track', 'Attempt', 'Status', 'Seed', 'Completed UTC', 'Won', 'Score', 'Result',
  'Round', 'Heading', 'Choice ID', 'Choice', 'Outcome', 'Feedback', 'Lesson', 'Metrics',
].map(key => ({key}));

function report(id, progress) {
  if (progress?.track !== id) fail(400, 'Choose your training record for this track.');
  // A finished journal is also at history[0]. Replays can share a seed, so
  // distinguish attempts by the session counter, never by scenario seed.
  const runs = progress.history.slice(0,5).map((run,i) => ({run, attempt:progress.sessions-i}));
  if (progress.playing) runs.unshift({run:progress, attempt:progress.sessions+1, active:true});
  const rows = [];
  for (const {run,attempt,active} of runs) {
    for (const entry of run.journal.length ? run.journal : [{}]) {
      rows.push({
        Track:id, Attempt:attempt, Status:active ? 'In progress' : 'Complete', Seed:run.seed,
        'Completed UTC':run.day, Won:active ? '' : run.won ? 'Yes' : 'No', Score:run.score, Result:run.title,
        Round:entry.round, Heading:entry.heading, 'Choice ID':entry.key, Choice:entry.choice,
        Outcome:entry.feedback?.title, Feedback:entry.feedback?.text, Lesson:entry.feedback?.lesson,
        Metrics:entry.metrics?.map(m => m.label + ' = ' + m.value).join(' | '),
      });
    }
  }
  return toCsv(columns, rows);
}

async function workbook(id, size) {
  const name = id + '-' + size + '.pdf';
  return {name, data:await readFile(new URL('../../data/play-learn/' + name, import.meta.url))};
}

// Called after the route checks learner identity, project and seller access.
// Neither the buyer package nor the owner draft depends on personal data.
export async function download(reply, kind, course, progress) {
  const send = (type, name, data) => reply.type(type)
    .header('Content-Disposition', 'attachment; filename="' + name + '"').send(data);
  if (kind === 'field') {
    // Keep the playable document out of the signed-in application's origin.
    const game = await fieldEdition();
    reply.header('X-Content-Type-Options', 'nosniff');
    return send('application/octet-stream', 'market-campaign.html', game);
  }
  if (kind === 'instructor') {
    const text = await readFile(new URL('../../docs/wire-in/play-and-learn.md', import.meta.url));
    return send('text/plain; charset=utf-8', 'play-learn-workshop.txt', text);
  }
  if (kind === 'seller') return send('text/plain; charset=utf-8', 'play-learn-seller.txt', seller);
  if (kind === 'collection') {
    const files = await Promise.all(catalogue.flatMap(([id]) => [workbook(id,'letter'),workbook(id,'a4')]));
    return send('application/zip', bundle, zipStore([{name:'README.txt',data:Buffer.from(guide)}, ...files]));
  }
  const id = course?.id;
  if (typeof id !== 'string' || !Object.hasOwn(workbookTitles,id)) fail(400, 'Choose a training track.');
  if (kind === 'report') return send('text/csv; charset=utf-8', 'play-learn-' + id + '-report.csv', report(id,progress));
  if (kind === 'letter' || kind === 'a4') {
    const file = await workbook(id,kind);
    return send('application/pdf', file.name, file.data);
  }
  fail(400, 'Choose a training download.');
}
