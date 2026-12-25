// Lane 4: YouTube channel tracking (G105) and the weekly AI social recommendations job (G107).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

for (const k of ['YOUTUBE_API_KEY', 'GOOGLE_API_KEY', 'PSI_API_KEY']) delete process.env[k];

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const social = await import('../src/tools/social.js');
const youtube = await import('../src/integrations/youtube.js');
const reco = await import('../src/jobs/social_reco.js');
const { tick, enqueue } = await import('../src/jobs.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-l4s", "pro")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "MGR", "acmeproperty.example", 2840)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'pro' }, project: { id: pr.insertId, name: 'MGR', domain: 'acmeproperty.example', location_code: 2840 } };
}

test('G105: channel references parse; the tracker needs a key; Refresh stores one stats row per channel and shows the change', async () => {
  assert.deepEqual(youtube.parseChannelRef('https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv'), { type: 'id', value: 'UCabcdefghijklmnopqrstuv' });
  assert.deepEqual(youtube.parseChannelRef('https://www.youtube.com/@SampleRealtor/videos'), { type: 'handle', value: '@SampleRealtor' });
  assert.deepEqual(youtube.parseChannelRef('@kwcommonwealth'), { type: 'handle', value: '@kwcommonwealth' });
  assert.deepEqual(youtube.parseChannelRef('youtube.com/user/oldname'), { type: 'username', value: 'oldname' });
  assert.equal(youtube.parseChannelRef('not a channel!'), null);

  const { workspace, project } = await seed();
  const ctx = (query = {}) => ({ workspace, project, plan: PLANS.pro, input: { run: query.run === '1', date: '30d' },
    req: { query, method: query.run === '1' ? 'POST' : 'GET', auth: { kind: 'session', workspace, user: { role: 'owner' } } } });
  let vm = await getTool('social/tracker').handler(ctx());
  assert.equal(vm.state, 'needs');
  assert.match(vm.needs.envVar, /YOUTUBE_API_KEY/);
  assert.match(vm.needs.envVar, /META_PAGE_TOKEN/);
  assert.ok(!vm.kpis);

  process.env.PSI_API_KEY = 'psi-key-test';
  try {
    assert.equal(youtube.apiKey().envVar, 'PSI_API_KEY', 'the deployed Google key is accepted');
    await q('INSERT INTO youtube_channels (project_id, channel_ref, ours) VALUES (?, "@SampleRealtor", 1), (?, "@kwcommonwealth", 0)', [project.id, project.id]);
    let subs = { '@SampleRealtor': 6, '@kwcommonwealth': 1200 };
    const urls = [];
    social.deps.youtubeHttp = async (url) => {
      urls.push(url);
      const u = new URL(url);
      const ref = u.searchParams.get('forHandle') || u.searchParams.get('id');
      const id = ref.startsWith('UC') ? ref : `UC${ref.replace('@', '').padEnd(22, 'x').slice(0, 22)}`;
      const handle = Object.keys(subs).find((h) => `UC${h.replace('@', '').padEnd(22, 'x').slice(0, 22)}` === id) || ref;
      return { ok: true, json: async () => ({ items: [{ id, snippet: { title: handle.replace('@', '') }, statistics: { subscriberCount: String(subs[handle]), hiddenSubscriberCount: false, videoCount: '10', viewCount: '5000' } }] }) };
    };
    vm = await getTool('social/tracker').handler(ctx());
    assert.equal(vm.state, 'ok');
    assert.equal(urls.length, 0, 'a page load never calls the API');
    vm = await getTool('social/tracker').handler(ctx({ run: '1', action: 'youtube' }));
    assert.match(vm.flash, /Refreshed 2 channel/);
    assert.ok(urls[0].includes('part=snippet,statistics') && urls[0].includes('key=psi-key-test'));
    subs = { '@SampleRealtor': 9, '@kwcommonwealth': 1190 };
    vm = await getTool('social/tracker').handler(ctx({ run: '1', action: 'youtube' }));
    assert.ok(urls.slice(2).every((u) => u.includes('id=UC')), 'resolved channel ids are reused');
    const ours = vm.tables[0].rows.find((r) => r.whose === 'ours');
    assert.equal(ours.subscribers, 9);
    assert.equal(ours.subsChange, 3);
    assert.equal(vm.tables[0].rows.find((r) => r.whose === 'competitor').subsChange, -10);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM youtube_channel_stats')).n), 4);
  } finally { delete process.env.PSI_API_KEY; social.deps.youtubeHttp = undefined; }
});

test('G107: weekly recommendations read only our stored posts; no key stores the reason and no text; dashboard shows them', async () => {
  assert.equal(reco.isoWeek(new Date('2026-10-01T00:00:00Z')), '2026-W40');
  assert.equal(reco.isoWeek(new Date('2027-01-01T00:00:00Z')), '2026-W53');
  assert.equal(reco.nextMonday5(new Date('2026-10-01T10:00:00Z')).toISOString(), '2026-10-05T05:00:00.000Z');
  const { workspace, project } = await seed();
  await q('INSERT INTO social_posts (project_id, channel, body, status, published_at, media_url) VALUES (?, "facebook", "New listing in Richmond: 3 bed ranch.", "published", NOW() - INTERVAL 2 DAY, "https://x/y.jpg"), (?, "gbp", "Open house Saturday.", "published", NOW() - INTERVAL 9 DAY, NULL), (?, "facebook", "Old post", "published", NOW() - INTERVAL 60 DAY, NULL)', [project.id, project.id, project.id]);
  const facts = reco.postFacts(await q('SELECT * FROM social_posts WHERE published_at >= NOW() - INTERVAL 28 DAY'));
  assert.equal(facts.posts, 2);
  assert.deepEqual(facts.byChannel, { facebook: 1, gbp: 1 });
  assert.equal(facts.withMedia, 1);

  const savedKey = config.anthropicKey;
  try {
    config.anthropicKey = '';
    let r = await reco.writeReco(project);
    assert.equal(r.written, false);
    let row = await one('SELECT * FROM social_recommendations');
    assert.equal(row.body, null);
    assert.match(row.note, /ANTHROPIC_API_KEY/);
    assert.equal(row.posts_read, 2, 'the 60-day-old post is outside the 28-day window');

    let sent = null;
    reco.deps.claude = async ({ user, system }) => { sent = { user, system }; return { text: '1. Post twice on Facebook next week.\n2. Add a photo to the Business Profile post.', model: 'fake' }; };
    await enqueue('social_reco', { key: `social-reco:${project.id}`, projectId: project.id, once: true }, { workspaceId: workspace.id });
    await tick();
    row = await one('SELECT * FROM social_recommendations');
    assert.match(row.body, /Post twice on Facebook/);
    assert.match(sent.user, /New listing in Richmond/);
    assert.doesNotMatch(sent.user, /Old post/);
    assert.match(sent.system, /never invent engagement/);
    const job = await one('SELECT state FROM jobs WHERE type = "social_reco" AND JSON_EXTRACT(payload, "$.once") = true');
    assert.equal(job.state, 'done');

    const dash = await getTool('social/dashboard').handler({ workspace, project, plan: PLANS.pro, input: {}, req: { query: {} } });
    const t = dash.tables.find((x) => /Weekly recommendations/.test(x.title));
    assert.equal(t.rows.length, 2);
    assert.equal(t.rows[0].text, 'Post twice on Facebook next week.');
    assert.ok(await one('SELECT id FROM jobs WHERE type = "social_reco" AND state = "queued" AND JSON_EXTRACT(payload, "$.key") = "social-reco"'), 'weekly job queued');
  } finally { config.anthropicKey = savedKey; reco.deps.claude = undefined; }
});
