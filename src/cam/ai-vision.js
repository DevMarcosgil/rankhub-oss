/**
 * CompanyCam Pro — AI Photo Intelligence & Draft Scope Adapter (Ship Dark)
 */

import { suggestAutoTags } from './smart-tags.js';

const DAMAGE_SIGNALS = [
  { key: 'hail_impact', label: 'Possible Hail Bruising / Impact', severity: 'medium', regex: /\b(hail|bruise|impact|spatter|granule loss)\b/i },
  { key: 'wind_uplift', label: 'Wind Crease / Missing Shingles', severity: 'high', regex: /\b(wind|crease|lifted|missing shingle|blown off|torn)\b/i },
  { key: 'active_leak', label: 'Active Water Intrusion / Leak', severity: 'high', regex: /\b(active leak|water intrusion|wet decking|drip|water stain|mold)\b/i },
  { key: 'flashing_gap', label: 'Flashing / Penetration Deterioration', severity: 'medium', regex: /\b(flashing|pipe boot|cracked collar|chimney|pitch pan|counter[- ]?flash)\b/i },
  { key: 'ponding_water', label: 'Flat Roof Ponding / Blocked Drain', severity: 'medium', regex: /\b(ponding|standing water|clogged drain|scupper)\b/i },
  { key: 'safety_flag', label: 'Safety / Access Attention Required', severity: 'high', regex: /\b(hazard|exposed wire|rotten|soft decking|unsafe|fall risk)\b/i },
];

export function analyzePhotoLocally(photo = {}) {
  const text = [photo.filename, photo.caption, photo.notes, photo.shot_key, ...(photo.tags || [])]
    .filter(Boolean)
    .join(' ')
    .replace(/[_.\/-]+/g, ' ');

  const suggested_tags = suggestAutoTags(photo);
  const detections = [];
  for (const sig of DAMAGE_SIGNALS) {
    if (sig.regex.test(text)) {
      detections.push({
        code: sig.key,
        label: sig.label,
        severity: sig.severity,
        confidence: 0.72,
        source: 'heuristic_local',
      });
    }
  }

  const draft_caption =
    photo.caption && photo.caption.trim().length > 10
      ? photo.caption.trim()
      : detections.length > 0
        ? `Draft: ${detections.map((d) => d.label).join('; ')} (${suggested_tags.slice(0, 3).join(', ') || 'Field Photo'}).`
        : `Draft: Field documentation photo${suggested_tags.length ? ` tagged ${suggested_tags.slice(0, 3).join(', ')}` : ''}.`;

  const draft_scope_items = detections.map((d) => ({
    title: `Inspect & address: ${d.label}`,
    severity: d.severity,
    photo_id: photo.id ?? null,
    status: 'draft',
    cost_cents: null,
    requires_owner_approval: true,
  }));

  return {
    provider: 'local_heuristic',
    live_ai_used: false,
    status: 'draft',
    draft_caption,
    suggested_tags,
    detections,
    draft_scope_items,
  };
}

export function createAiVisionAdapter({ env = process.env, liveProvider = null } = {}) {
  const liveEnabled = env.CCAM_AI_VISION_LIVE === '1' && typeof liveProvider === 'function';

  return {
    liveEnabled,
    async analyzePhoto(photo = {}) {
      if (!liveEnabled) {
        return analyzePhotoLocally(photo);
      }
      const result = await liveProvider(photo);
      const safeScope = Array.isArray(result?.draft_scope_items)
        ? result.draft_scope_items.map((item) => ({
            ...item,
            status: 'draft',
            cost_cents: null,
            requires_owner_approval: true,
          }))
        : [];
      return {
        provider: result?.provider || 'live_vision',
        live_ai_used: true,
        status: 'draft',
        draft_caption: String(result?.draft_caption || '').slice(0, 500),
        suggested_tags: Array.isArray(result?.suggested_tags) ? result.suggested_tags : suggestAutoTags(photo),
        detections: Array.isArray(result?.detections) ? result.detections : [],
        draft_scope_items: safeScope,
      };
    },
  };
}
