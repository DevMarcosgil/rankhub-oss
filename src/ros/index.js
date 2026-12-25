/**
 * RankHub ROS — Master Barrel Entry Point (All 10 Apps + Field, Ops, Hub, Workflows, Final Closure & v2-v4 Extensions)
 * Node 22 ESM (Node 18+ compatible) | Zero external dependencies | Ship Dark (enabled=false default)
 */

export * from './ros-universal-schema.js';
export * from './ros-shell-guarded.js';
export * from './ros-route-fixes.js';
export * from './ros-contractor-workflows.js';
export * from './ros-today-engine.js';
export * from './ros-jobs-suite.js';
export * from './ros-schedule-engine.js';
export * from './ros-customers-engine.js';
export * from './ros-calls-engine.js';
export * from './ros-capture-engine.js';
export * from './ros-money-engine.js';
export * from './ros-grow-engine.js';
export * from './ros-ask-engine.js';
export * from './ros-settings-engine.js';
export * from './ros-job-costing-engine.js';
export * from './ros-branding-guard.js';
export * from './ros-proposal-builder.js';
export * from './ros-invoice-builder.js';
export * from './ros-change-order-engine.js';
export * from './ros-job-checklist-engine.js';
export * from './ros-review-request-engine.js';
export * from './ros-mileage-engine.js';
export * from './ros-weather-reschedule-engine.js';
export * from './ros-subcontractor-engine.js';
export * from './ros-customer-portal-engine.js';
export * from './ros-materials-list-engine.js';
export * from './ros-maintenance-reminder-engine.js';
export * from './ros-timecard-engine.js';
export * from './ros-eod-deposit-engine.js';
export * from './ros-signature-engine.js';
export * from './ros-photo-report-engine.js';
export * from './ros-pm-properties-engine.js';
export * from './ros-quick-lead-engine.js';
export * from './ros-followup-engine.js';
export * from './ros-recurring-service-engine.js';
export * from './ros-equipment-engine.js';
export * from './ros-dispatch-sheet-engine.js';
export * from './ros-insurance-helper-engine.js';
export * from './ros-a11y-readability-guard.js';
export * from './ros-tax-pack-engine.js';
export * from './ros-completion-cert-engine.js';

import { registerRosFullSuiteRoutes } from './ros-full-suite-plugin.js';
import { registerRosPagesRoutes } from './ros-pages-plugin.js';
import { registerLicenseCenter } from './ros-license-routes.js';
import { registerRosOpsPagesRoutes } from './ros-ops-pages-plugin.js';
import { registerRosHubPagesRoutes } from './ros-hub-pages-plugin.js';
import { registerRosFieldWorkflowsRoutes } from './ros-field-workflows-plugin.js';
import { registerRosFinalClosureRoutes } from './ros-final-closure-plugin.js';
import { registerRosFieldExtensionsRoutes } from './ros-field-extensions-plugin.js';
import { registerRosOpsExtensionsRoutes } from './ros-ops-extensions-plugin.js';
import { registerRosSuiteV2ExtensionsRoutes } from './ros-suite-v2-extensions-plugin.js';
import { registerRosSuiteV3ExtensionsRoutes } from './ros-suite-v3-extensions-plugin.js';
import { registerRosSuiteV4ExtensionsRoutes } from './ros-suite-v4-extensions-plugin.js';
import { registerMarketReports } from './ros-market-routes.js';
import { registerRosTasksRoutes } from './ros-tasks-plugin.js';

/**
 * Single 1-line Fastify registration for the entire 10-App ROS UI Overhaul.
 * Strictly Ship Dark: mounts 0 routes unless enabled === true.
 */
export function registerRosAllRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const core = registerRosFullSuiteRoutes(app, { enabled: true, store });
  const pages = registerRosPagesRoutes(app, { enabled: true, store });
  // Keep ros-remaining-pages-plugin.js unmounted. The related pages own the
  // eight reads and the opt-in approval decision. Never register them twice.
  const opsPages = registerRosOpsPagesRoutes(app, { enabled: true, store });
  const hubPages = registerRosHubPagesRoutes(app, { enabled: true, store });
  const tasksPages = registerRosTasksRoutes(app, { enabled: true, store });
  const fieldWorkflows = registerRosFieldWorkflowsRoutes(app, { enabled: true, store });
  const finalClosure = registerRosFinalClosureRoutes(app, { enabled: true, store });
  const field = registerRosFieldExtensionsRoutes(app, { enabled: true, store });
  const ops = registerRosOpsExtensionsRoutes(app, { enabled: true, store });
  const v2 = registerRosSuiteV2ExtensionsRoutes(app, { enabled: true, store });
  const v3 = registerRosSuiteV3ExtensionsRoutes(app, { enabled: true, store });
  const v4 = registerRosSuiteV4ExtensionsRoutes(app, { enabled: true, store });
  return {
    mounted: true,
    routes: [
      ...core.routes,
      ...pages.routes,
      ...opsPages.routes,
      ...registerLicenseCenter(app),
      ...hubPages.routes,
      ...tasksPages.routes,
      ...fieldWorkflows.routes,
      ...finalClosure.routes,
      ...field.routes,
      ...ops.routes,
      ...v2.routes,
      ...v3.routes,
      ...v4.routes,
      ...registerMarketReports(app),
    ],
  };
}
