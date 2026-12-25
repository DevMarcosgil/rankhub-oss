/**
 * Job-to-SEO Flywheel for RankHub SEO Fix Engine (Wave 2).
 *
 * Converts a completed field_job + real field_photos into 3 draft-only assets:
 * 1. WordPress Neighborhood Job Log (always status: 'draft')
 * 2. Google Business Profile Update Post (draft-only)
 * 3. City + Service Google Review SMS (draft-only)
 *
 * Guardrail: NEVER invents photos, prices, or warranty terms.
 * If photos are empty, sets needs_real_photos = true and inserts an explicit checklist reminder.
 */

function clean(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function slugify(str) {
  return clean(str)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function buildJobFlywheelPack({
  workspace_id,
  project_id,
  job = {},
  photos = [],
  brand = {},
} = {}) {
  const jobId = Number(job.id || 0);
  if (!workspace_id || !project_id) {
    throw new Error('project_required');
  }
  if (!jobId) {
    throw new Error('job_id_required');
  }

  const city = clean(job.city || '');
  const state = clean(job.state || '');
  const neighborhood = clean(job.neighborhood || '');
  const serviceName = clean(job.service_name || job.title || 'Service Call');
  const serviceSlug = slugify(serviceName);
  const brandName = clean(brand.name || 'Our Team');
  const phone = clean(brand.phone || '');
  const reviewUrl = clean(brand.review_url || job.review_url || '');
  const customerFirst = clean(job.customer_first_name || '');
  const summary = clean(job.summary || `${serviceName} completed in ${city || 'the local area'}.`);

  const validPhotos = Array.isArray(photos)
    ? photos.filter((p) => p && (p.id || p.url)).map((p, idx) => ({
        id: p.id ?? null,
        url: p.url || null,
        alt_text: clean(p.alt_text || p.caption || `${serviceName} in ${city}${state ? `, ${state}` : ''} - photo ${idx + 1}`),
      }))
    : [];

  const needsRealPhotos = validPhotos.length === 0;
  const locationLabel = [neighborhood, city, state].filter(Boolean).join(', ') || 'Local Service Area';
  const wpSlug = slugify(`job-log-${city || 'local'}-${serviceSlug}-${jobId}`);

  const wpJobLog = {
    draft_type: 'wp_job_log',
    status: 'draft',
    is_job_log: true,
    needs_real_photos: needsRealPhotos,
    slug: wpSlug,
    title: `${serviceName} in ${city || 'Local Area'}${state ? `, ${state}` : ''}`,
    summary,
    location_label: locationLabel,
    photos: validPhotos,
    publish_blocker: needsRealPhotos ? 'Attach at least 1 real before/after job photo before publishing.' : null,
  };

  const gbpPost = {
    draft_type: 'gbp_post',
    status: 'draft',
    needs_real_photos: needsRealPhotos,
    city,
    service_slug: serviceSlug,
    summary: [
      `Just wrapped up ${serviceName.toLowerCase()} in ${locationLabel}.`,
      summary,
      phone ? `Need an inspection in ${city || 'the area'}? Call ${brandName} at ${phone}.` : `Reach out to ${brandName} for an on-site inspection.`,
    ].join(' '),
    call_to_action: 'CALL',
    photo_ids: validPhotos.map((p) => p.id).filter(Boolean),
  };

  const greeting = customerFirst ? `Hi ${customerFirst}, ` : 'Hi, ';
  const reviewSms = {
    draft_type: 'review_sms',
    status: 'draft',
    needs_real_photos: false,
    city,
    service_slug: serviceSlug,
    body: `${greeting}thanks for trusting ${brandName} with your ${serviceName.toLowerCase()}${city ? ` in ${city}` : ''}. If you have 30 seconds, a quick Google review mentioning the ${serviceName.toLowerCase()} helps local neighbors find us${reviewUrl ? `: ${reviewUrl}` : '.'}`,
    review_url: reviewUrl || null,
  };

  return {
    workspace_id: Number(workspace_id),
    project_id: Number(project_id),
    job_id: jobId,
    city,
    service_slug: serviceSlug,
    needs_real_photos: needsRealPhotos,
    photo_ids: validPhotos.map((p) => p.id).filter(Boolean),
    drafts: [wpJobLog, gbpPost, reviewSms],
  };
}
