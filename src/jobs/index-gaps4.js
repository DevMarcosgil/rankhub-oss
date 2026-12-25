// Lane 4 job handlers (2026-10-01). Imported by src/routes/gaps4.js (so buildApp() registers them for the
// in-process tick and /jobs/tick) and by the Traffic and Social tool modules that queue them.
//   competitor_sitemaps  weekly sitemap diff of watched competitor domains (G53), own fetch, no paid call
//   social_reco          weekly Claude recommendations from our own stored posts (G107), gated on the key
//   social_youtube_refresh weekly public YouTube channel stats for explicitly opted-in channels (G105)
export { ensureCompetitorSitemaps, runSitemapDiff } from './competitor_sitemaps.js';
export { ensureSocialReco, writeReco } from './social_reco.js';
export { ensureYouTubeRefreshJobs } from './youtube_refresh.js';
