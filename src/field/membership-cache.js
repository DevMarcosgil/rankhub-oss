// 109 (PR #97 review): the workspace switcher's list (workspace_members + the workspace's switcher toggle) is read by
// currentUser on every signed-in request. It changes only on a switch, a membership removal or a toggle, so it is
// cached per process for a minute, keyed by user + active workspace + session version (a switch or a removal of the
// active workspace changes the key). Writes that change the list clear it outright. A stale entry can only show a
// workspace in the menu; switching re-checks the membership in the database (src/field/settings.js switchWorkspace).
const TTL_MS = 60 * 1000;
const MAX = 5000;
const cache = new Map();

export function cacheKey(user) {
  return `${user.id}:${user.workspace_id}:${user.session_version || 0}`;
}
export function getCached(key, now = Date.now()) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.exp <= now) { cache.delete(key); return null; }
  return hit.value;
}
export function setCached(key, value, now = Date.now()) {
  if (cache.size >= MAX) cache.delete(cache.keys().next().value); // oldest first (Map keeps insertion order)
  cache.set(key, { value, exp: now + TTL_MS });
}
// userId: clear that user's entries; nothing: clear all (a workspace toggle touches every member).
export function clearMemberships(userId = null) {
  if (userId == null) { cache.clear(); return; }
  const prefix = `${userId}:`;
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) cache.delete(k);
}
export const cacheSize = () => cache.size;
