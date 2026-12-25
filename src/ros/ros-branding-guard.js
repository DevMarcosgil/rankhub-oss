/**
 * RankHub ROS — Proposal & Invoice Per-Project Branding Guard
 * Node 22 ESM | Zero external dependencies
 *
 * Ensures every customer-facing proposal/invoice uses ONLY the active project's
 * branding, phone, and palette, with zero cross-company leaks or placeholder tokens.
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export const BRAND_PALETTES = Object.freeze({
  crr: { primary: '#0F2942', accent: '#D97706', label: 'Navy & Amber' },
  cps: { primary: '#111827', accent: '#C2410C', label: 'Charcoal & Terracotta' },
  default: { primary: '#0F172A', accent: '#1E3A8A', label: 'Slate & Navy' },
});

const FORBIDDEN_LEAK_PATTERNS = [
  /\bwhite\s+services\s+group\b/i,
  /\bwsg\b/i,
  /\[insert\s+[^\]]+\]/i,
  /\[tbd\]/i,
];

export function validateProposalBranding({ project = {}, companyProfile = {}, proposal = {} } = {}) {
  const issues = [];
  const projectId = Number(project.id || companyProfile.project_id || 0) || null;
  const companyName = sanitizeContractorCopy(companyProfile.name || project.name || '');
  const phone = sanitizeContractorCopy(companyProfile.phone || '');
  const email = sanitizeContractorCopy(companyProfile.email || '');
  const brandKey = Object.prototype.hasOwnProperty.call(BRAND_PALETTES, String(companyProfile.brand_key || '').toLowerCase())
    ? String(companyProfile.brand_key).toLowerCase()
    : 'default';

  if (!projectId) issues.push('Missing active business (project) ID.');
  if (companyName.length < 2) issues.push('Company name is missing for this business.');
  if (!phone && !email) issues.push('Add a business phone number or email before sending proposals.');

  const scanText = `${companyName} ${proposal.title || ''} ${proposal.notes || ''} ${proposal.terms || ''}`;
  for (const rx of FORBIDDEN_LEAK_PATTERNS) {
    if (rx.test(scanText)) {
      issues.push('Remove placeholder or cross-company text before sending to a customer.');
      break;
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    safe_header: {
      project_id: projectId,
      company_name: companyName || 'Your Business',
      phone,
      email,
      palette: BRAND_PALETTES[brandKey],
    },
  };
}
