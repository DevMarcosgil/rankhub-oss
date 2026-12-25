// Local, authenticated calendar download. Include only the current dated deadlines,
// never internal notes, people, financial information, document numbers or links.
function safe(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\,;]/g, '\\$&');
}
function fold(line) {
  let out = '', size = 0;
  for (const c of line) {
    const n = Buffer.byteLength(c);
    if (size + n > 75) { out += '\r\n '; size = 1; }
    out += c; size += n;
  }
  return out;
}
export function fleetCalendar(scope, view) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RankHub//Fleet//EN', 'CALSCALE:GREGORIAN'];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  for (const item of view.items) {
    const events = [['insurance', 'Insurance expires', item.insurance], ['registration', 'Registration expires', item.registration],
    ...item.plans.map(p => ['plan-' + p.id, p.title, p.dueOn])];
    for (const [id, title, on] of events) {
      if (!on || on < view.today) continue;
      const uid = [scope.workspaceId, scope.projectId, item.key.replace(':', '-'), id].join('-');
      lines.push('BEGIN:VEVENT', 'UID:' + uid + '@fleet.rankhub', 'SEQUENCE:' + view.revision, 'DTSTAMP:' + stamp,
        'DTSTART;VALUE=DATE:' + on.replaceAll('-', ''), 'SUMMARY:' + safe(item.name + ' · ' + title), 'TRANSP:TRANSPARENT',
        'BEGIN:VALARM', 'TRIGGER:-P7D', 'ACTION:DISPLAY', 'DESCRIPTION:Fleet deadline in one week', 'END:VALARM', 'END:VEVENT');
    }
  }
  lines.push('END:VCALENDAR', '');
  return lines.map(fold).join('\r\n');
}
