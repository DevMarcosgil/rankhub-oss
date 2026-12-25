// Phase E job handlers. server.js imports this next to src/jobs/index.js (phase C).
import './ai_run.js';
import './news_watch.js';
import './social_publish.js';
import './social_planner.js'; // wave 2 lane 13: recurring posts, category queues, RSS drafts
import './report_email.js';
import './asset_health.js'; // lane B: nightly status-only check of every asset
