/**
 * CompanyCam Pro — RankHub Spine Bridge (Design Law 3: One Spine, Extended)
 */

export function buildProposalPhotoPayload({ job_id, photos = [], beforeAfterPairs = [], brand_key = 'default' } = {}) {
  return {
    target_spine: 'field_proposals',
    job_id: Number(job_id),
    brand_key,
    sections: [
      {
        kind: 'photo_gallery',
        title: 'Site Documentation',
        items: photos.map((p) => ({
          photo_id: p.id,
          caption: p.caption || p.filename,
          tags: p.tags || [],
          has_annotations: Boolean(p.annotation_count > 0 || (p.annotations && p.annotations.length > 0)),
        })),
      },
      ...(beforeAfterPairs.length > 0
        ? [
            {
              kind: 'before_after_showcase',
              title: 'Before & After Comparisons',
              pairs: beforeAfterPairs.map((ba) => ({
                pair_id: ba.id,
                title: ba.title,
                before_photo_id: ba.before_photo_id,
                after_photo_id: ba.after_photo_id,
                layout_mode: ba.layout_mode,
              })),
            },
          ]
        : []),
    ],
  };
}

export function buildEstimateDraftItemsFromWalkthrough({ job_id, walkthrough } = {}) {
  const items = Array.isArray(walkthrough?.extracted_items) ? walkthrough.extracted_items : [];
  return {
    target_spine: 'field_estimate_items',
    job_id: Number(job_id),
    status: 'draft',
    requires_owner_pricing: true,
    items: items.map((it) => ({
      source_walkthrough_id: walkthrough?.id ?? null,
      description: it.title,
      location: it.location || 'unspecified',
      severity: it.severity || 'low',
      linked_photo_id: it.photo_id ?? null,
      qty: 1,
      unit_cost_cents: null,
      unit_price_cents: null,
      cost_cents: null,
    })),
  };
}

export function buildNeedsBidHandoff({ workspace_id, project_id, source_job_id, finding, photo_ids = [] } = {}) {
  return {
    target_spine: 'field_jobs',
    workspace_id: Number(workspace_id),
    project_id: Number(project_id),
    source_job_id: Number(source_job_id),
    status: 'needs_bid',
    title: `Needs Bid: ${String(finding?.title || 'Extra Site Finding').slice(0, 140)}`,
    location: finding?.location || 'unspecified',
    severity: finding?.severity || 'medium',
    linked_photo_ids: photo_ids.map(Number).filter(Number.isFinite),
    cost_cents: null,
    auto_repaired_on_site: false,
  };
}
