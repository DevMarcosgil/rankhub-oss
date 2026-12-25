// One anonymous daily reminder per category. Never put employee names,
// worker IDs, document details, account IDs or links into a shared calendar.
import { createHash } from 'node:crypto';

export function trainingCalendar(scope, team, today) {
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//RankHub//Team//EN','CALSCALE:GREGORIAN'];
  const dates=new Set();
  for (const p of team) {
    for (const c of Object.values(p.certificates)) {
      if (c.expires && c.expires>=today && !c.revoked) dates.add(c.expires+'|Credential renewal');
    }
    for (const goal of Object.values(p.goals)) {
      if (!goal.complete && goal.due>=today) dates.add(goal.due+'|Training review');
    }
  }
  const stamp=new Date().toISOString().replace(/[-:]/g,'').slice(0,15)+'Z';
  for (const entry of [...dates].sort()) {
    const [date,kind]=entry.split('|');
    const key=[scope.workspaceId,scope.projectId,entry].join('/');
    const uid=createHash('sha256').update(key).digest('hex').slice(0,32);
    lines.push('BEGIN:VEVENT','UID:'+uid+'@team.rankhub','DTSTAMP:'+stamp,'DTSTART;VALUE=DATE:'+date.replaceAll('-',''),
      'SUMMARY:'+kind+' · Check team roster','TRANSP:TRANSPARENT','BEGIN:VALARM','TRIGGER:-P7D',
      'ACTION:DISPLAY','DESCRIPTION:Review team deadlines','END:VALARM','END:VEVENT');
  }
  return [...lines,'END:VCALENDAR',''].join('\r\n');
}
