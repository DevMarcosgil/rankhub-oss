/**
 * RankHub ROS — Before / After Photo Proof-of-Work Report Engine
 * Node 22 ESM | Zero external dependencies
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';
import { validateProposalBranding } from './ros-branding-guard.js';

export function buildBeforeAfterReportViewModel({
  project = {},
  companyProfile = {},
  job = {},
  photos = [],
} = {}) {
  const branding = validateProposalBranding({
    project,
    companyProfile,
    proposal: { title: job.title || '' },
  });

  const scoped = (Array.isArray(photos) ? photos : []).map((p) => ({
    id: p.id ?? null,
    phase: String(p.phase || 'during').toLowerCase(),
    caption: sanitizeContractorCopy(p.caption || p.label || 'Job photo'),
    url: String(p.thumb_url || p.url || ''),
    taken_at: p.taken_at || null,
  }));

  const before = scoped.filter((p) => p.phase === 'before');
  const during = scoped.filter((p) => p.phase === 'during');
  const after = scoped.filter((p) => p.phase === 'after');

  return {
    project_id: branding.safe_header.project_id,
    header: branding.safe_header,
    job_title: sanitizeContractorCopy(job.title || 'Completed Work'),
    job_address: sanitizeContractorCopy(job.address || ''),
    total_photos: scoped.length,
    before,
    during,
    after,
    ready_to_share: before.length > 0 && after.length > 0,
    missing_notice: before.length === 0 || after.length === 0
      ? 'Add at least 1 Before photo and 1 After photo for a complete proof-of-work report.'
      : null,
  };
}
