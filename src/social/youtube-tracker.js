// Store public YouTube channel statistics for the social tracker. Auto-refresh is per channel and off by default.
import { q } from '../db.js';
import * as youtube from '../integrations/youtube.js';

export async function refreshYoutube(projectId, { http, autoOnly = false } = {}) {
  const chans = await q(`SELECT id,channel_ref,channel_id FROM youtube_channels WHERE project_id=?${autoOnly ? ' AND auto_refresh=1' : ''} ORDER BY id`, [projectId]);
  const out = { ok: 0, missing: 0, errors: [] };
  for (const channel of chans) {
    try {
      const stats = await youtube.channelStats(channel.channel_id ? { type: 'id', value: channel.channel_id } : channel.channel_ref, { http });
      if (!stats) { out.missing++; continue; }
      await q('UPDATE youtube_channels SET channel_id=?,title=? WHERE id=? AND project_id=?', [stats.channelId, stats.title, channel.id, projectId]);
      await q('INSERT INTO youtube_channel_stats (channel_ref_id,subscribers,subscribers_hidden,videos,views) VALUES (?,?,?,?,?)', [channel.id, stats.subscribers, stats.subscribersHidden ? 1 : 0, stats.videos, stats.views]);
      out.ok++;
    } catch (error) {
      if (error.code === 'needs_credentials') throw error;
      out.errors.push(`${channel.channel_ref}: ${error.message}`);
    }
  }
  return out;
}
