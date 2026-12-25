// Local-time formatting for humans. Every rendered timestamp goes through here (spec 2026-10-04 §2).
const DT = new Map();
function formatter(tz, kind) {
  const key = `${tz}|${kind}`;
  if (!DT.has(key)) {
    const opts = kind === 'date'
      ? { timeZone: tz, month: 'short', day: 'numeric', year: 'numeric' }
      : { timeZone: tz, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    DT.set(key, new Intl.DateTimeFormat('en-US', opts));
  }
  return DT.get(key);
}
function plain(s) { return s.replace(/[  ]/g, ' '); }
export function fmtLocal(value, tz = 'America/New_York', kind = 'datetime') {
  if (value == null || value === '') return '—';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  try { return plain(formatter(tz, kind).format(d)); } catch { return plain(formatter('America/New_York', kind).format(d)); }
}
