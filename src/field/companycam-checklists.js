// src/field/companycam-checklists.js
// CompanyCam Upgrade Wave 2: Photo Checklist Templates & Required-Shot Closeout Gate.
// Ships 4 built-in field templates (Commercial Roof Inspection, Residential Roof Inspection,
// Facility PM Walkthrough, Job Closeout) with zero invented prices, warranty years, or door codes.
// Node 22 ESM, zero external deps.

export const STARTER_CHECKLIST_TEMPLATES = Object.freeze([
  {
    key: 'commercial-roof-inspection',
    name: 'Commercial Roof Inspection',
    trade: 'commercial_roofing',
    items: [
      { key: 'front-elevation', label: 'Building Front Elevation & Address', stage: 'before', required: true, min_photos: 1 },
      { key: 'roof-access', label: 'Roof Access Point (Ladder / Hatch)', stage: 'before', required: true, min_photos: 1 },
      { key: 'field-overview', label: 'Roof Field Wide Overviews (4 Corners)', stage: 'before', required: true, min_photos: 4 },
      { key: 'drains-scuppers', label: 'Drains, Scuppers & Ponding Areas', stage: 'before', required: true, min_photos: 2 },
      { key: 'penetrations-curbs', label: 'HVAC Curbs, Pipe Boots & Flashings', stage: 'before', required: true, min_photos: 3 },
      { key: 'perimeter-coping', label: 'Parapet Walls, Coping & Edge Metal', stage: 'before', required: true, min_photos: 2 },
      { key: 'damage-closeups', label: 'Active Leaks, Tears, or Seam Separations', stage: 'before', required: false, min_photos: 0 },
    ],
  },
  {
    key: 'residential-roof-inspection',
    name: 'Residential Roof & Storm Inspection',
    trade: 'residential_roofing',
    items: [
      { key: 'house-front', label: 'Front Elevation & Mailbox / House Number', stage: 'before', required: true, min_photos: 1 },
      { key: 'elevations-all', label: 'Left, Rear & Right Elevations', stage: 'before', required: true, min_photos: 3 },
      { key: 'eave-drip-edge', label: 'Eave, Drip Edge & Gutter Condition', stage: 'before', required: true, min_photos: 2 },
      { key: 'slopes-overview', label: 'All Roof Slopes Wide Shots', stage: 'before', required: true, min_photos: 2 },
      { key: 'valleys-flashing', label: 'Valleys, Chimney & Pipe Boots', stage: 'before', required: true, min_photos: 2 },
      { key: 'attic-decking', label: 'Attic / Interior Moisture Check (If Accessible)', stage: 'before', required: false, min_photos: 0 },
    ],
  },
  {
    key: 'facility-pm-walkthrough',
    name: 'Facility Maintenance PM Walkthrough',
    trade: 'facility_maintenance',
    items: [
      { key: 'exterior-grounds', label: 'Exterior Entry, Sidewalks & Parking Lot', stage: 'before', required: true, min_photos: 2 },
      { key: 'mechanical-hvac', label: 'HVAC / Mechanical Units & Filters', stage: 'during', required: true, min_photos: 2 },
      { key: 'plumbing-restrooms', label: 'Restrooms, Fixtures & Under-Sink Dry Check', stage: 'during', required: true, min_photos: 2 },
      { key: 'safety-exits', label: 'Exit Signs, Extinguishers & Egress Clear', stage: 'during', required: true, min_photos: 2 },
      { key: 'completed-work', label: 'Completed Repairs & Clean Site Verification', stage: 'after', required: true, min_photos: 2 },
    ],
  },
  {
    key: 'job-closeout-packet',
    name: 'Jobsite Closeout & Final Walkthrough',
    trade: 'general',
    items: [
      { key: 'completed-overview', label: 'Completed Work Wide Overviews', stage: 'after', required: true, min_photos: 2 },
      { key: 'detail-verification', label: 'Key Repairs / Flashings / Finishes Close-Up', stage: 'after', required: true, min_photos: 2 },
      { key: 'cleanup-magnet', label: 'Grounds Cleanup & Material Removal', stage: 'after', required: true, min_photos: 2 },
      { key: 'customer-signoff', label: 'Final Walkthrough Sign-Off Photo', stage: 'after', required: false, min_photos: 0 },
    ],
  },
]);

export function getStarterChecklistTemplate(templateKey) {
  return STARTER_CHECKLIST_TEMPLATES.find((t) => t.key === String(templateKey || '').trim()) || null;
}

export function evaluateChecklistCompletion(templateItems = [], linkedPhotosByItemKey = {}) {
  const items = Array.isArray(templateItems) ? templateItems : [];
  const results = [];
  let requiredTotal = 0;
  let requiredSatisfied = 0;
  let totalPhotosLinked = 0;

  for (const item of items) {
    const photoIds = Array.isArray(linkedPhotosByItemKey[item.key]) ? linkedPhotosByItemKey[item.key] : [];
    const count = photoIds.length;
    totalPhotosLinked += count;
    const minNeeded = item.required ? Math.max(1, Number(item.min_photos || 1)) : Number(item.min_photos || 0);
    const satisfied = count >= minNeeded;
    if (item.required) {
      requiredTotal++;
      if (satisfied) requiredSatisfied++;
    }
    results.push({
      key: item.key,
      label: item.label,
      stage: item.stage || 'before',
      required: Boolean(item.required),
      min_photos: minNeeded,
      photo_count: count,
      satisfied,
      missing_count: satisfied ? 0 : minNeeded - count,
    });
  }

  const percentComplete = requiredTotal === 0 ? 100 : Math.round((requiredSatisfied / requiredTotal) * 100);
  const missingRequired = results.filter((r) => r.required && !r.satisfied);

  return {
    readyForCloseout: missingRequired.length === 0,
    percentComplete,
    requiredTotal,
    requiredSatisfied,
    totalPhotosLinked,
    missingRequired,
    items: results,
  };
}
