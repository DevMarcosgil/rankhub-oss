// Roofr L5 (RX-w1-19, RX-w6-49): the folder names every new job gets. Pure, so settings-core and the profile loader share it.
// One folder name per line; blank lines and repeats dropped, at most 20 kept.
export const MAX_JOB_FOLDERS = 20;
export function folderList(text) {
  // The column is a JSON array; the settings form sends one name per line. Accept either.
  if (Array.isArray(text)) text = text.join('\n');
  else if (typeof text === 'string' && text.trim().startsWith('[')) { try { const a = JSON.parse(text); if (Array.isArray(a)) text = a.join('\n'); } catch { /* treat as lines */ } }
  const seen = new Set(); const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const name = raw.trim().replace(/\s+/g, ' ').slice(0, 120);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase()); out.push(name);
    if (out.length >= MAX_JOB_FOLDERS) break;
  }
  return out;
}
// Form input -> one list, no JSON parsing (a lone "[2026]" is a folder name). An array stays an array; text is split by lines. Repeats dropped, nothing cut off, so the caller can check count and length.
export function folderInputList(input) {
  const raw = Array.isArray(input) ? input.map(x => String(x ?? '')) : String(input ?? '').split(/\r?\n/);
  const seen = new Set(); const out = [];
  for (const r of raw) {
    const name = r.trim().replace(/\s+/g, ' ');
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase()); out.push(name);
  }
  return out;
}
