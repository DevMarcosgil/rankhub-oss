/**
 * RankHub ROS — App 10: Settings & Admin Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Renames "All Tools" -> "Settings & Admin" into 6 clean contractor groups,
 * enforces per-project /settings/company isolation, and hides developer info
 * behind a sanitized drawer with zero server paths or env-var names.
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export const SETTINGS_ADMIN_GROUPS = Object.freeze([
  {
    id: 'business',
    title: 'Business Profile & Branding',
    links: [
      { label: 'Company Name, Logo & Proposal Header', href: '/ros/settings/company' },
      { label: 'Business Hours & Service Area', href: '/local/gbp-audit' },
    ],
  },
  {
    id: 'team',
    title: 'Team & Permissions',
    links: [
      { label: 'Admin Home', href: '/settings/admin' },
      { label: 'Crew & Office Users', href: '/settings/members' },
      { label: 'Owner Approvals', href: '/ros/approvals' },
    ],
  },
  {
    id: 'comms',
    title: 'Phone & Messaging',
    links: [
      { label: 'Phone Numbers & Call Routing', href: '/ros/calls' },
      { label: 'Email & Text Templates', href: '/ros/messages' },
    ],
  },
  {
    id: 'money',
    title: 'Billing & Books',
    links: [
      { label: 'Payments & Invoices Setup', href: '/ros/money' },
      { label: 'Books & Categories', href: '/ros/money/books' },
      { label: '1099 Contractors', href: '/ros/money/1099' },
    ],
  },
  {
    id: 'web',
    title: 'Website & Domains',
    links: [
      { label: 'Web Domains', href: '/settings/domains' },
      { label: 'Lead Scoring', href: '/settings/scoring' },
    ],
  },
  {
    id: 'advanced',
    title: 'Advanced & System',
    links: [
      { label: 'Integrations & Connections', href: '/settings/connectors' },
      { label: 'API & MCP', href: '/ros/settings/api-mcp' },
      { label: 'System Diagnostics', href: '/settings/developer' },
    ],
  },
]);

export function buildSettingsAdminViewModel({ project = null, projects = [], allProjects = null } = {}) {
  const activeId = Number(project?.id || 0) || null;
  const activeName = sanitizeContractorCopy(project?.name || 'Your Business');
  const shape = (p) => ({
    id: Number(p.id),
    name: sanitizeContractorCopy(p.name || `Business #${p.id}`),
    active: Number(p.id) === activeId,
  });
  const safeProjects = (Array.isArray(projects) ? projects : []).map(shape);
  // Migration 926: the manager list is every project (hidden included, flagged) — the surface
  // where a hidden business is shown again. Callers that pass no allProjects manage what they list.
  const managerSource = Array.isArray(allProjects) ? allProjects : (Array.isArray(projects) ? projects : []);
  const businessManager = managerSource.map((p) => ({ ...shape(p), hidden: Number(p.hidden) === 1 || p.hidden === true }));

  return {
    title: 'Settings & Admin',
    active_project_id: activeId,
    active_business_name: activeName,
    businesses: safeProjects,
    business_manager: businessManager,
    groups: SETTINGS_ADMIN_GROUPS,
    company_settings_href: activeId ? `/settings/company?project=${encodeURIComponent(String(activeId))}` : '/settings/company',
    stays_in_ros: true,
  };
}
