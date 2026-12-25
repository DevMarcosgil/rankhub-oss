// The header inputs every tool handler receives as ctx.input. One builder for the HTML tool page
// (app.js toolPage) and the API (src/api/tools.js) so both hand a handler the same shape.
export const RANGES = ['1m', '6m', '1y', '2y', 'all'];

export function buildInput(query = {}, project = null) {
  return {
    domain: String(query.domain || project?.domain || '').trim().toLowerCase(),
    keyword: String(query.keyword || '').trim(),
    url: String(query.url || '').trim(),
    competitors: String(query.competitors || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 4),
    location: Number(query.location) || Number(project?.location_code) || 2840, // a non-numeric ?location= falls back instead of reaching SQL as NaN
    device: query.device === 'mobile' ? 'mobile' : 'desktop',
    date: String(query.date || '30d'),
    range: RANGES.includes(String(query.range || '').toLowerCase()) ? String(query.range).toLowerCase() : '6m',
    tab: String(query.tab || '').trim().toLowerCase().slice(0, 40),
    match: String(query.match || 'all').trim().toLowerCase().slice(0, 20),
    include: String(query.include || '').trim().toLowerCase().slice(0, 200),
    exclude: String(query.exclude || '').trim().toLowerCase().slice(0, 200),
    prompt: String(query.prompt || '').trim(),
    draft: String(query.draft || '').slice(0, 60000),
    run: query.run === '1',
  };
}
