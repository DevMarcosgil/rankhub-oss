// src/field/companycam-annotations-and-claims.js
// CompanyCam Upgrade Wave 8: Vector photo annotation validator (arrows, boxes, circles, callouts,
// freehand, measurements) + Insurance/Adjuster Evidence Packet manifest builder.
// Node 22 ESM, zero external deps.

export const ANNOTATION_TOOLS = Object.freeze(['arrow', 'box', 'circle', 'freehand', 'text', 'measure']);

function clampUnit(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(1, Math.round(num * 10000) / 10000));
}

export function validatePhotoAnnotations(strokes = [], { maxStrokes = 100, maxPointsPerStroke = 300 } = {}) {
  if (!Array.isArray(strokes)) {
    return { ok: false, error: 'Annotations payload must be an array of strokes' };
  }
  if (strokes.length > maxStrokes) {
    return { ok: false, error: `Annotation count exceeds limit (${maxStrokes})` };
  }
  const clean = [];
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    if (!s || typeof s !== 'object') return { ok: false, error: `Stroke ${i} must be an object` };
    const tool = String(s.tool || '').trim().toLowerCase();
    if (!ANNOTATION_TOOLS.includes(tool)) {
      return { ok: false, error: `Stroke ${i} uses unsupported tool "${tool}"` };
    }
    const color = /^#[0-9a-fA-F]{6}$/.test(String(s.color || '')) ? String(s.color).toLowerCase() : '#ef4444';
    const rawPoints = Array.isArray(s.points) ? s.points : [];
    if (rawPoints.length === 0 || rawPoints.length > maxPointsPerStroke) {
      return { ok: false, error: `Stroke ${i} must contain 1 to ${maxPointsPerStroke} normalized points` };
    }
    const points = [];
    for (const pt of rawPoints) {
      if (!Array.isArray(pt) || pt.length !== 2) return { ok: false, error: `Stroke ${i} contains malformed point` };
      const x = clampUnit(pt[0]);
      const y = clampUnit(pt[1]);
      if (x === null || y === null) return { ok: false, error: `Stroke ${i} contains non-numeric coordinates` };
      points.push([x, y]);
    }
    const label = String(s.label || '').replace(/[<>\r\n\0]/g, '').trim().slice(0, 120);
    clean.push({ tool, color, points, label });
  }
  return { ok: true, strokes: clean };
}

export function buildInsuranceEvidencePacketManifest({
  workspaceId,
  job,
  photos = [],
  beforeAfterPairs = [],
  checklistEvaluation = null,
  stampsByPhotoId = {},
} = {}) {
  if (!job || !job.id) return { ok: false, error: 'Valid job object is required' };
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) return { ok: false, error: 'Valid workspaceId is required' };

  const scopedPhotos = (Array.isArray(photos) ? photos : []).filter(
    (p) => p && (!p.workspace_id || Number(p.workspace_id) === wid),
  );

  const sections = {
    before: [],
    damage: [],
    during: [],
    after: [],
    other: [],
  };

  for (const p of scopedPhotos) {
    const st = String(p.stage || 'other').toLowerCase();
    const bucket = sections[st] ? st : 'other';
    sections[bucket].push({
      id: p.id,
      caption: String(p.caption || '').slice(0, 240),
      taken_at: p.taken_at || null,
      has_annotated: Boolean(p.has_annotated),
      evidence_sha256: stampsByPhotoId[p.id]?.sha256 || null,
    });
  }

  return {
    ok: true,
    packet: {
      workspace_id: wid,
      job_id: job.id,
      job_code: String(job.job_code || ''),
      generated_at: new Date().toISOString(),
      total_photos: scopedPhotos.length,
      before_after_count: Array.isArray(beforeAfterPairs) ? beforeAfterPairs.length : 0,
      checklist_ready: checklistEvaluation ? Boolean(checklistEvaluation.readyForCloseout) : null,
      checklist_percent: checklistEvaluation ? Number(checklistEvaluation.percentComplete || 0) : null,
      sections,
    },
  };
}
