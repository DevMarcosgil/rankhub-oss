import { writeFileSync } from 'node:fs';
import { paths, strategyCatalog } from '../src/ros/strategy-catalog.js';
const key=t=>t.key;
const tracks=new Map([...strategyCatalog('services'),...strategyCatalog('realty')].map(t=>[key(t),t]));
const lines=['# Business strategy decisions','',
  'Open **Grow → Strategy turns** from either territory board. The app offers 95 moves for each industry. Eighteen paths are shared. The field supervisor and broker have separate paths. [Read the operating rules](strategy-seasons.md).','',
  'This table is generated from the executable playbook with `node scripts/strategy-guide.mjs`. Every row is a playable owner decision. The signs indicate the desired direction. Choose a realistic target, cash limit and time limit in the app.',''];
for(const [k,t] of tracks) {
  const role=k==='field'?'Home services':k==='property'?'Real estate':'Both industries';
  lines.push('## '+t.name,'',t.role+' · '+role+' · '+paths[t.aim],'',
    '| Step | Strategy mechanic | Decision | Evidence to measure | Required steps |','|---|---|---|---|---|');
  for(const [i,p] of t.plays.entries()){
    const pre=p.needs.map(n=>n.split('-')[1]).join(' and ')||'Open';
    lines.push('| '+(i+1)+' | '+p.mechanic+' | **'+p.title+'** — '+p.description+' | '+(p.direction==='up'?'↑ ':'↓ ')+p.metric+' | '+pre+' |');
  }
  lines.push('');
}
writeFileSync(new URL('../docs/wire-in/strategy-decisions.md',import.meta.url),lines.join('\n'));
