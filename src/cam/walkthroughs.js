/**
 * CompanyCam Pro — Walkthrough Notes & Voice-to-Punchlist Engine
 */

import crypto from 'node:crypto';

const ACTION_VERBS = /\b(replace|repair|re-?seal|seal|caulk|patch|clean|clear|tighten|re-?flash|flash|paint|remove|install|inspect|bid|quote|fix|swap|secure|check)\b/i;
const SEVERITY_HIGH = /\b(urgent|active leak|water intrusion|hazard|safety|missing|exposed|structural|emergency|mold|rotten)\b/i;
const SEVERITY_MED = /\b(damaged|cracked|loose|worn|rust|ponding|lifted|creased|bruised|clogged|deteriorated)\b/i;
const LOCATION_HINT = /\b(north|south|east|west|front|rear|back|left|right|ridge|valley|chimney|attic|kitchen|bath|bathroom|hallway|parapet|drain|scupper|eave|gable|soffit|fascia|rtu|hvac)\b/i;

export function extractPunchlistFromWalkthrough({ transcript_text = '', segments = [], photo_ids = [] } = {}) {
  const items = [];
  const sources = Array.isArray(segments) && segments.length > 0
    ? segments.map((s, idx) => ({
        text: String(s.text || '').trim(),
        timestamp_sec: Number.isFinite(Number(s.timestamp_sec)) ? Number(s.timestamp_sec) : idx * 15,
        photo_id: s.photo_id != null ? Number(s.photo_id) : (photo_ids[idx] ?? null),
      }))
    : String(transcript_text || '')
        .split(/(?<=[.!?])\s+|\n+/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((text, idx) => ({
          text,
          timestamp_sec: idx * 10,
          photo_id: photo_ids[idx] ?? photo_ids[0] ?? null,
        }));

  for (const seg of sources) {
    if (!seg.text || seg.text.length < 6) continue;
    const hasAction = ACTION_VERBS.test(seg.text);
    const hasSeverity = SEVERITY_HIGH.test(seg.text) || SEVERITY_MED.test(seg.text);
    if (!hasAction && !hasSeverity) continue;

    const severity = SEVERITY_HIGH.test(seg.text)
      ? 'high'
      : SEVERITY_MED.test(seg.text)
        ? 'medium'
        : 'low';
    const locMatch = seg.text.match(LOCATION_HINT);
    const needsBid = /\b(needs[_ -]?bid|extra|out of scope|quote|bid)\b/i.test(seg.text);

    items.push({
      id: `pl_${crypto.randomBytes(4).toString('hex')}`,
      title: seg.text.slice(0, 140),
      location: locMatch ? locMatch[0].toLowerCase() : 'unspecified',
      severity,
      needs_bid: needsBid,
      photo_id: seg.photo_id,
      timestamp_sec: seg.timestamp_sec,
      status: 'draft',
      cost_cents: null,
    });
  }

  return items;
}

export function buildWalkthroughSummary(title, items = []) {
  const high = items.filter((i) => i.severity === 'high').length;
  const med = items.filter((i) => i.severity === 'medium').length;
  const low = items.filter((i) => i.severity === 'low').length;
  const needsBid = items.filter((i) => i.needs_bid).length;
  if (items.length === 0) {
    return `${title}: Walkthrough recorded with 0 action items extracted.`;
  }
  return `${title}: ${items.length} draft item(s) extracted (${high} high, ${med} medium, ${low} low${needsBid ? `, ${needsBid} flagged needs_bid` : ''}).`;
}

export function createWalkthroughRecord(input = {}) {
  const title = String(input.title || 'Site Walkthrough').trim().slice(0, 180);
  const segments = Array.isArray(input.segments) ? input.segments : [];
  const photo_ids = Array.isArray(input.photo_ids) ? input.photo_ids.map(Number).filter(Number.isFinite) : [];
  const transcript_text = String(input.transcript_text || segments.map((s) => s.text).join(' ')).trim();
  const extracted_items = extractPunchlistFromWalkthrough({ transcript_text, segments, photo_ids });
  const summary = input.summary ? String(input.summary).trim() : buildWalkthroughSummary(title, extracted_items);

  return {
    job_id: Number(input.job_id),
    title,
    summary,
    transcript_text,
    segments,
    extracted_items,
    photo_ids,
    status: 'draft',
  };
}
