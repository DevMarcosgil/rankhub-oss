// Fixed public destinations. No query strings, request headers, session data or redirect following.
export async function inspectTarget(commit, expectedMigrations, request = fetch) {
  if (!/^[a-f0-9]{40}$/.test(commit) || !Number.isSafeInteger(expectedMigrations) || expectedMigrations < 1) {
    throw Error('A full release SHA and applied migration count are required.');
  }
  const origin = 'https://verticalagent.app';
  const options = { redirect:'error', cache:'no-store', signal:AbortSignal.timeout(3500) };
  const home = await request(origin+'/',options);
  if (home.status !== 200 || home.redirected || !/^text\/html\b/i.test(home.headers.get('content-type') || '')) {
    throw Error('Target must serve its own HTML directly.');
  }
  const text = await home.text();
  if (!text.includes('data-launch-brief') || !text.includes('/static/launch-brief.js')) throw Error('New home missing.');
  const health = await request(origin+'/healthz',options);
  if (health.status !== 200 || health.redirected) throw Error('Health unavailable.');
  const status = await health.json();
  if (status.ok !== true || status.db !== true || status.worker?.healthy !== true ||
      status.commit !== commit.slice(0,7) || status.migrations !== expectedMigrations) throw Error('Release verification failed.');
  return { origin, commit, expectedMigrations, home:true, health:true, migrations:true, tls:true, verifiedAt:new Date().toISOString() };
}

// Share only a concurrent probe. A later visit rechecks the reverse redirect.
const pending = new Map();
export async function targetReady(commit, expectedMigrations) {
  const key = commit + ':' + expectedMigrations;
  if (!pending.has(key)) {
    pending.set(key, inspectTarget(commit,expectedMigrations).then(()=>true,()=>false).finally(()=>pending.delete(key)));
  }
  return pending.get(key);
}
