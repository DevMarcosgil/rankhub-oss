// YouTube Data API v3, read-only public channel statistics (G105). channels.list costs 1 quota unit and
// needs only an API key. Key lookup: YOUTUBE_API_KEY, then GOOGLE_API_KEY, then PSI_API_KEY (the Google
// API key scripts/deploy.py already passes to Hostinger; the same key answered channels.list with HTTP 200
// on 2026-09-30, docs/phase-f/24-social.md). No key: callers render a needs card.
const API = 'https://www.googleapis.com/youtube/v3/channels';

export function apiKey() {
  for (const k of ['YOUTUBE_API_KEY', 'GOOGLE_API_KEY', 'PSI_API_KEY']) {
    const v = String(process.env[k] || '').trim();
    if (v) return { key: v, envVar: k };
  }
  return null;
}

export function isConfigured() {
  return !!apiKey();
}

export function needs() {
  return { what: 'a Google API key with the YouTube Data API v3 enabled', envVar: 'YOUTUBE_API_KEY (or GOOGLE_API_KEY / PSI_API_KEY)', how: 'Google Cloud console > APIs & Services > enable "YouTube Data API v3" on the key\'s project; add the key to the environment and restart.' };
}

// Accepts a channel URL, a UC... id or an @handle. Returns { type: 'id'|'handle'|'username', value } or null.
export function parseChannelRef(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const id = /(?:^|\/channel\/)(UC[A-Za-z0-9_-]{22})(?:[/?#]|$)/.exec(raw);
  if (id) return { type: 'id', value: id[1] };
  const handle = /(?:^|youtube\.com\/)@([A-Za-z0-9._-]{3,100})/.exec(raw);
  if (handle) return { type: 'handle', value: `@${handle[1]}` };
  const user = /youtube\.com\/(?:user|c)\/([A-Za-z0-9._-]{2,100})/.exec(raw);
  if (user) return { type: 'username', value: user[1] };
  if (/^[A-Za-z0-9._-]{3,100}$/.test(raw)) return { type: 'handle', value: `@${raw}` };
  return null;
}

const toNum = (v) => (v == null ? null : Number(v));

function mapItem(it) {
  const st = it.statistics || {};
  return { channelId: it.id, title: it.snippet?.title || null, subscribers: st.hiddenSubscriberCount ? null : toNum(st.subscriberCount), subscribersHidden: !!st.hiddenSubscriberCount, videos: toNum(st.videoCount), views: toNum(st.viewCount) };
}

// Fetches one channel by reference. Returns the mapped stats or null when YouTube has no such channel.
export async function channelStats(ref, { http = fetch } = {}) {
  const k = apiKey();
  if (!k) throw Object.assign(new Error('YouTube API key missing'), { code: 'needs_credentials' });
  const p = typeof ref === 'string' ? parseChannelRef(ref) : ref;
  if (!p) throw new Error('not a YouTube channel URL, id or @handle');
  const param = p.type === 'id' ? `id=${encodeURIComponent(p.value)}` : p.type === 'handle' ? `forHandle=${encodeURIComponent(p.value)}` : `forUsername=${encodeURIComponent(p.value)}`;
  const res = await http(`${API}?part=snippet,statistics&${param}&key=${encodeURIComponent(k.key)}`, { headers: { Accept: 'application/json' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube ${res.status}: ${json?.error?.message || 'request failed'}`);
  const it = (json.items || [])[0];
  return it ? mapItem(it) : null;
}
