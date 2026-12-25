import { businessTime } from '../field/store.js';
import { translator, crewTranslator } from '../i18n.js';
import { config } from '../config.js';
import { icon } from '../ui/icons.js';
import { buildRosDock } from '../routes/library.js';

export const CLASSIC_BY_ROS_ROUTE = Object.freeze({
  '/ros/concierge/referrals': '/concierge/referrals',
  '/ros/office': '/office/documents',
  '/ros/office/document': '/office/document',
  '/ros/office/document-view': '/office/document-view',
  '/ros/concierge/referrals/new': '/concierge/referral-new',
  '/ros/concierge/referrals/detail': '/concierge/referral',
  '/ros/today': '/field/home',
  '/ros/jobs': '/field/board',
  '/ros/jobs/:id': '/field/job',
  '/ros/jobs/:id/hub': '/field/job',
  '/ros/jobs/:id/change-orders': '/field/change-orders',
  '/ros/jobs/:id/photo-report': '/field/photos',
  '/ros/jobs/:id/completion': '/field/job',
  '/ros/jobs/:id/portal': '/field/job',
  '/ros/jobs/:id/materials': '/field/orders',
  '/ros/jobs/:id/costing': '/field/profit',
  '/ros/jobs/:id/checklist': '/field/checklists',
  '/ros/jobs/:id/proposal': '/field/proposals',
  '/ros/jobs/:id/invoice': '/field/payments',
  '/ros/jobs/:id/review': '/local/review-link',
  '/ros/jobs/:id/insurance': '/field/claim',
  '/ros/jobs/:id/sign': '/crm/contracts',
  '/ros/schedule': '/field/calendar',
  '/ros/schedule/dispatch': '/field/dispatch',
  '/ros/schedule/weather': '/field/calendar',
  '/ros/schedule/assign': '/field/calendar',
  '/ros/money': '/field/payments',
  '/ros/money/invoices': '/field/receivables',
  '/ros/money/eod': '/books/deposit',
  '/ros/money/tax-pack': '/books/home',
  '/ros/money/1099': '/books/1099',
  '/ros/money/subcontractors': '/books/vendors',
  '/ros/money/books': '/books/home',
  '/ros/money/mileage': '/books/mileage',
  '/ros/customers': '/crm/contacts',
  '/ros/customers/new': '/crm/contacts',
  '/ros/customers/:id': '/crm/contacts',
  '/ros/leads/new': '/crm/leads',
  '/ros/calls': '/crm/phone',
  '/ros/calls/log': '/crm/phone',
  '/ros/messages': '/crm/conversations',
  '/ros/follow-ups': '/crm/tasks',
  '/ros/tasks': '/crm/tasks',
  '/ros/tasks/:id': '/crm/tasks',
  '/ros/capture': '/field/photos',
  '/ros/capture/gallery': '/field/photos',
  '/ros/capture/drafts': '/field/photo-inbox',
  '/ros/jobs/:id/brief': '/field/job',
  '/ros/work-log': '/field/board',
  ...(config.harness?.tab ? { '/ros/harness': '/harness' } : {}),
  '/ros/pipeline': '/crm/opportunities',
  '/ros/estimates': '/field/estimates',
  '/ros/approvals': '/pm/approvals',
  '/ros/properties': '/pm/properties',
  '/ros/timecards': '/field/timesheets',
  '/ros/equipment': '/books/fixed-assets',
  '/ros/service-plans': '/field/calendar',
  '/ros/recurring-plans': '/field/plans',
  '/ros/reminders': '/crm/tasks',
  ...(config.flows?.enabled ? { '/ros/flows': '/flows' } : {}),
  ...(config.agentLibrary ? { '/ros/agents': '/agents' } : {}),
  '/ros/settings': '/settings/workspace',
  '/ros/settings/company': '/settings/company',
  '/ros/ask': '/field/search',
  '/ros/grow': '/seo/dashboard',
  '/ros/grow/board': '/seo/dashboard',
  '/ros/grow/campaigns': '/seo/dashboard',
  '/ros/grow/website-health': '/seo/dashboard',
  '/ros/grow/fence': '/field/board',
  '/ros/grow/production': '/field/performance',
  '/ros/grow/companies': '/crm/contacts',
  '/ros/grow/fleet': '/books/fixed-assets',
  '/ros/grow/hiring': '/settings/members',
  '/ros/grow/journey': '/seo/dashboard',
  '/ros/grow/launch': '/seo/dashboard',
  '/ros/grow/launch/preview': '/seo/dashboard',
  '/ros/grow/licenses': '/settings/company',
  '/ros/grow/market': '/seo/dashboard',
  '/ros/grow/market-review': '/local/review-link',
  '/ros/grow/realty': '/crm/leads',
  '/ros/grow/report': '/seo/dashboard',
  '/ros/grow/resources': '/seo/dashboard',
  '/ros/grow/scorecard': '/seo/dashboard',
  '/ros/grow/stock': '/field/orders',
  '/ros/grow/strategy': '/seo/dashboard',
  '/ros/grow/territories': '/field/map',
  '/ros/grow/twin': '/seo/dashboard',
  '/ros/grow/twin/brief': '/seo/dashboard',
  '/ros/apps': '/overview',
});

export function buildRosNativeShellLocals(
  req,
  settings = {},
  { projectId = null, classicHref = null, backHref = null, backLabel = null } = {}
) {
  const rawBrand = String(settings?.project?.brand_key || '').toLowerCase();
  const brandKey = ['crr', 'cps'].includes(rawBrand) ? rawBrand : 'default';
  const route = req?.routeOptions?.url || String(req?.url || '/ros/today').split('?')[0];
  const switchPath = route.includes('/:id') ? route.split('/:id')[0] : route;

  let classicToggleHref = classicHref;
  if (!classicToggleHref) {
    const classicPath = CLASSIC_BY_ROS_ROUTE[route] || '/overview';
    const params = new URLSearchParams();
    if (projectId) params.set('project', String(projectId));
    if (route.startsWith('/ros/jobs/:id') && req?.params?.id) {
      params.set('job', String(req.params.id));
    } else if (route === '/ros/customers/:id' && req?.params?.id) {
      params.set('contact', String(req.params.id));
    }
    const qs = params.toString();
    classicToggleHref = qs ? `${classicPath}?${qs}` : classicPath;
  }

  const libDock = req?.auth ? buildRosDock(req) : undefined;
  const es = req?.lang === 'es';

  return {
    brandKey,
    tr: translator(req?.lang),
    fieldTime: value => value && Number.isFinite(new Date(value).getTime()) ? businessTime(value) : '—',
    crewTr: crewTranslator(req?.lang),
    auth: req?.auth || null, // the language switcher partial checks for a signed-in person
    i18nEs: !!config.i18nEs,
    crewSpanish: Boolean(req?.lang === 'es' && (config.crm?.i18nPageBodies || config.i18nEs)),
    crewLanguage: config.crm?.i18nPageBodies && req?.auth && projectId && /^\/ros\/(jobs|customers|timecards|schedule|today|calls|capture|estimates|settings|money|ask|grow|apps|all-tools|leads|messages|mileage|equipment|properties|service-plans|recurring-plans|reminders)(?:\/|$)/.test(route)
      ? { text: translator(req.lang), projectId }
      : null,
    icon,
    libDock,
    currentPath: route === '/ros/timecards/clock' ? '/ros/timecards' : String(req?.url || '').split('?')[0],
    lang: req?.lang || 'en',
    nativeNav: {
      projects: Array.isArray(settings?.projects) ? settings.projects : [],
      switchPath,
      persistView: Boolean(req?.uiLibraryMode),
    },
    uiShell: 'ros',
    rosSchema: {
      zones: {
        topbar: {
          project_name: settings?.project?.name || 'RankHub',
          classic_toggle_href: classicToggleHref,
        },
      },
    },
    rosBack: backHref ? { back_url: backHref, back_label: translator(req?.lang)(backLabel) || (es ? 'Atrás' : 'Back') } : null,
  };
}
