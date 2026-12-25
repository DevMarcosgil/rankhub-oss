/**
 * RankHub ROS — App 8: Grow Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Collapses Grow's 130 SEO links into 3 plain-English contractor doors
 * plus 1 collapsed Advanced Research Desk (zero env-var leaks, zero jargon).
 */

import { translateJargon } from './ros-universal-schema.js';

export const GROW_PRIMARY_DOORS = Object.freeze([
  {
    id: 'gbp',
    title: 'Google Business Profile',
    subtitle: 'Keep your hours, photos, and service area accurate on Google Maps.',
    cta_label: 'Check Google Profile',
    href: '/local/gbp-audit',
  },
  {
    id: 'website',
    title: 'Website & Reviews',
    subtitle: 'See how your site shows up locally and ask happy customers for reviews.',
    cta_label: 'Open Website Check',
    href: '/seo/optimizer',
  },
  {
    id: 'leads',
    title: 'Local Ads & Leads',
    subtitle: 'Track which calls and leads actually turned into paid jobs.',
    cta_label: 'View Marketing Return',
    href: '/books/marketing-roi',
  },
]);

export function buildGrowHubViewModel({ projectId = null, advancedTools = [] } = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const cleanedAdvanced = (Array.isArray(advancedTools) ? advancedTools : [])
    .filter((t) => t && t.href)
    .map((t) => ({
      title: translateJargon(t.title || t.label || 'Research Tool'),
      href: String(t.href),
    }));

  return {
    project_id: safeProjectId,
    headline: 'Grow Your Business',
    primary_doors: GROW_PRIMARY_DOORS,
    advanced_desk: {
      title: 'Advanced Research Desk',
      collapsed_by_default: true,
      count: cleanedAdvanced.length,
      tools: cleanedAdvanced,
    },
    stays_in_ros: true,
  };
}
