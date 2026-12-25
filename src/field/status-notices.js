import { readFile } from 'node:fs/promises';

const bundled = new URL('../../data/status-notices.json', import.meta.url);
const isoStamp = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));

export async function readStatusNotices(file = process.env.RANKHUB_STATUS_NOTICES_FILE || bundled, now = Date.now()) {
  const groups = { available: true, upcoming: [], active: [], history: [] };
  try {
    const rows = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(rows)) throw new Error('Invalid status notices');
    for (const row of rows) {
      if (!['maintenance', 'incident'].includes(row?.kind) || !isoStamp(row.start) ||
          (row.end != null && (!isoStamp(row.end) || Date.parse(row.end) < Date.parse(row.start))) ||
          typeof row.title !== 'string' || !row.title.trim() || typeof row.detail !== 'string') throw new Error('Invalid status notice');
      const start = Date.parse(row.start);
      if (start > now && row.kind === 'incident') continue;
      const end = row.end == null ? null : Date.parse(row.end);
      const key = end != null && end <= now ? 'history' : start > now ? 'upcoming' : 'active';
      groups[key].push({ kind: row.kind, title: row.title, detail: row.detail,
        start: new Date(start).toISOString(), end: end == null ? null : new Date(end).toISOString() });
    }
    groups.upcoming.sort((a,b) => a.start.localeCompare(b.start));
    groups.active.sort((a,b) => b.start.localeCompare(a.start));
    groups.history.sort((a,b) => b.end.localeCompare(a.end));
    return groups;
  } catch {
    return { available: false, upcoming: [], active: [], history: [] };
  }
}
