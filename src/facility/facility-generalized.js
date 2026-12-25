// Pack G — Facility Pack Generalization (Migrations 700-704).
// Brand-neutral Draft C blue-white design, zero organizational logos/trademarks.

export function resolveFacilityPageUrls(facilitySlug) {
  const slug = String(facilitySlug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
  return {
    slug,
    subdomain_url: `https://${slug}.verticalagent.app`,
    fallback_path: `/facility/${slug}`,
    theme: 'draft_c_blue_white',
  };
}

export function renderTwoKeyFacilityView({ keyRole = 'volunteer', volunteerName = '', jobs = [], inventory = [], history = [] } = {}) {
  if (keyRole === 'elder') {
    return {
      access_mode: 'elder_key',
      jobs: jobs.map((j) => ({ ...j })),
      inventory,
      history,
      costs_visible: true,
    };
  }
  const ownJobs = jobs
    .filter((j) => String(j.assignee || '').toLowerCase() === String(volunteerName || '').toLowerCase())
    .map(({ cost_cents, estimate_cents, ...safeJob }) => safeJob);
  return {
    access_mode: 'volunteer_key',
    jobs: ownJobs,
    inventory: [],
    history: [],
    costs_visible: false,
  };
}

// Card-only volunteer escalation rule enforced in code
export function submitVolunteerAction({ actionType = 'complete_card', matchesCardExactly = true, notes = '', photos = [] } = {}) {
  if (actionType === 'complete_card' && !matchesCardExactly) {
    return {
      allowed: false,
      must_use_report_issue: true,
      message: 'Volunteers can only complete the card as written. Use Report Issue to create a Needs Bid job.',
    };
  }
  if (actionType === 'report_issue') {
    return {
      allowed: true,
      new_job_status: 'Needs Bid',
      notes: String(notes || '').trim(),
      photos: Array.isArray(photos) ? photos : [],
    };
  }
  return { allowed: true, card_completed: true };
}

export function buildPortfolioRollup(buildings = []) {
  return {
    building_count: buildings.length,
    total_open_needs_bid: buildings.reduce((s, b) => s + Number(b.open_needs_bid || 0), 0),
    buildings: buildings.map((b) => {
      const total = Math.max(1, Number(b.total_cards || 0));
      const done = Number(b.completed_cards || 0);
      return {
        facility_slug: b.facility_slug,
        building_name: b.building_name,
        open_needs_bid: Number(b.open_needs_bid || 0),
        assigned_cards: Number(b.assigned_cards || 0),
        compliance_pct: Math.round((done / total) * 100),
      };
    }),
  };
}
