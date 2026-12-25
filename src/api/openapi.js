// OpenAPI 3.1 document for /api/v1, generated from the same tool list, action list and job starters the
// routes use, so it can never list a tool the API does not serve (test/api.v1.test.js checks both ways).
import { TYPE_KEYS } from '../field/measure-pages.js';
import { config } from '../config.js';
import { communicationsPaths } from './communications-spec.js';
import { notesDevicesPaths } from './notes-devices-spec.js';
import { w104Paths } from './parity-w104-spec.js';
import { engagementPaths } from './engagement-spec.js';
import { projectPaths } from './project-spec.js';
import { learnPaths } from './learn-spec.js';
import { realtyPaths } from './realty-openapi.js';
const J = (schema) => ({ 'application/json': { schema } });
const OBJ = { type: 'object', additionalProperties: true };
const ERR = { description: 'Error', content: J({ $ref: '#/components/schemas/Error' }) };
const STD = { 401: ERR, 429: { description: 'Rate limited (per key per minute). Retry-After says when.', content: J({ $ref: '#/components/schemas/Error' }) } };
const ok = (description, schema = OBJ) => ({ 200: { description, content: J(schema) }, ...STD });
const reportStatus = { type: 'string', enum: ['available', 'partial', 'not_available'] };
const reportSummary = {
  type: 'object', required: ['name', 'catalog', 'toolkit', 'status', 'cost_class', 'estimate_usd'],
  properties: {
    name: { type: 'string' }, catalog: { type: 'string' }, toolkit: { type: 'string' }, title: { type: 'string' },
    description: { type: 'string' }, usage: { type: 'string' }, rankhub_tool: { type: ['string', 'null'] }, tab: { type: 'string' },
    status: reportStatus, reason: { type: 'string', description: 'Coverage limitation for partial and unavailable reports.' },
    closest: { type: 'string', description: 'Related report with at least partial coverage.' },
    closest_status: { type: 'string', enum: ['available', 'partial'] },
    cost_class: { type: 'string' }, estimate_usd: { type: 'number' },
  },
};
const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'integer' } });

export function openapi({ tools, actions, jobs, version, server, ghl = [] }) {
  const paths = {
    ...projectPaths({ok,ERR,J,idParam}),
    '/api/v1/admin/spend-reconcile': { post: {
      operationId: 'reconcileSpendHolds', tags: ['admin'], summary: 'Preview or release open spend holds',
      description: 'Requires the workspace owner and write access. Acting sessions are refused. Preview first and verify provider charges. Confirming releases all reserved and uncertain holds in scope at execution time. This allows retries and does not issue refunds.',
      security: [{ bearer: [] }, { browserSession: [] }],
      requestBody: { content: J({ type: 'object', properties: {
        provider: { type: 'string', maxLength: 32, description: 'Omit to include all providers in this workspace.' },
        confirm: { type: 'boolean', default: false }, reason: { type: 'string' },
      }, if: { required: ['confirm'], properties: { confirm: { const: true } } },
      then: { required: ['reason'], properties: { reason: { type: 'string', minLength: 8 } } } }) },
      responses: { ...ok('Hold preview or release result', { oneOf: [
        { type: 'object', required: ['ok','dry_run','count','reservations'], properties: {
          ok: { const: true }, dry_run: { const: true }, count: { type: 'integer' }, reservations: { type: 'array', items: OBJ },
        } },
        { type: 'object', required: ['ok','dry_run','found','released','ids'], properties: {
          ok: { const: true }, dry_run: { const: false }, found: { type: 'integer' }, released: { type: 'integer' },
          ids: { type: 'array', items: { type: 'integer' } },
        } },
      ] }), 400: ERR, 403: ERR },
    } },
    ...(config.harnessPackagingEnabled ? {
      '/api/v1/harness/activity': { get: {
        operationId: 'getHarnessActivity', tags: ['harness'], summary: 'Read workspace plan, usage and recent activity',
        description: 'Requires read access. Includes API key names, prefixes and spend, without raw keys or request bodies.',
        responses: { ...ok('Workspace usage', { type: 'object', properties: {
          workspace_id: { type: 'integer' }, plan: { type: 'string' }, display_label: { type: 'string' },
          price_usd: { type: ['number','null'] }, caps: OBJ, harness: OBJ, month_spend_usd: { type: 'number' },
          keys: { type: 'array', items: OBJ }, last_30_days: { type: 'array', items: OBJ },
          recent_activity: { type: 'array', items: OBJ }, activity_note: { type: 'string' },
        } }), 403: ERR, 404: ERR },
      } },
    } : {}),
    ...communicationsPaths({ok,ERR,J}),
    ...notesDevicesPaths({ok,ERR,J}),
    ...w104Paths({ok,ERR,J}),
    ...engagementPaths({ok,ERR,J}),
    ...realtyPaths({ok,ERR,J}),
    '/api/v1/mcp-tools':{get:{operationId:'mcpToolDirectory',summary:'Enabled HTTP MCP tools with their input schemas and annotations',
      description:'Matches MCP tools/list. Individual calls recheck role, app access and key permissions.',
      responses:ok('Tools',{type:'object',properties:{tools:{type:'array',items:{type:'object',properties:{
        name:{type:'string'},description:{type:'string'},inputSchema:OBJ,annotations:OBJ},required:['name','inputSchema']}}}})}},

    ...(config.rosFullSuite?.enabled ? { '/api/v1/home-catalog':{ get:{
      operationId:'homeCatalog', tags:['Discovery'], summary:'ROS widget ideas and upcoming game concepts',
      description:'Static catalog. The launcher checks eligibility. Device pins and business data stay private.',
      responses:ok('Home screen catalog',{type:'object',properties:{
        screens:{type:'array',items:{type:'string'}},widgets:{type:'array',items:OBJ},
        challenges:{type:'array',items:OBJ},comingSoon:{type:'array',items:OBJ},guide:{type:'string'}
      }})
    }}} : {}),
    ...(config.rosFullSuite?.enabled ? learnPaths({ok,ERR,J}) : {}),
    '/api/v1': { get: { operationId: 'index', summary: 'API index', responses: ok('Index') } },
    '/api/v1/me': { get: { operationId: 'me', summary: 'The key\'s user, workspace and limits', responses: ok('Caller') } },
    '/api/v1/workspaces': { get: { operationId: 'listWorkspaces', summary: 'Workspaces this key can see (one: the key user\'s)', responses: ok('Workspaces') } },
    '/api/v1/projects': {
      get: { operationId: 'listProjects', summary: 'Projects of the workspace', responses: ok('Projects') },
      post: { operationId: 'createProject', summary: 'Create a project (plan project cap applies)', requestBody: { required: true, content: J({ type: 'object', required: ['domain'], properties: { domain: { type: 'string' }, name: { type: 'string' }, location_code: { type: 'integer' } } }) }, responses: { 201: { description: 'Created', content: J(OBJ) }, 400: ERR, ...STD } },
    },
    ...(config.seo?.projectContext ? { '/api/v1/projects/{id}/context': { get: { operationId: 'projectContext', summary: 'Read-only project context for agents (flag SEO_PROJECT_CONTEXT)', parameters: [idParam()], responses: { ...ok('ProjectContext'), 404: ERR } } } } : {}),
    ...(config.rosFullSuite?.enabled ? { '/api/v1/projects/{id}/strategy-brief': { get: {
      operationId:'businessStrategyBrief',summary:'Read aggregate map, competitor and campaign decisions for an owner with SEO access',
      description:'Stored data only. Period and previous totals are monthly. Status and lifetime totals reflect today. An optional simulation request returns only training assumptions and selected indicators. No writes or provider calls.',
      parameters:[idParam(),{name:'month',in:'query',description:'Past or current month, UTC',schema:{type:'string',pattern:'^20[0-9]{2}-(0[1-9]|1[0-2])$'}},
        {name:'simulation',in:'query',description:'Get a starter scenario for manual review only.',schema:{type:'string',enum:['services','realty']}}],
      responses:{...ok('Strategy brief',{oneOf:[{type:'object',required:['schemaVersion','projectId','month','map','competitors','campaigns','decisions'],
        properties:{schemaVersion:{type:'integer'},projectId:{type:'integer'},month:{type:'string'},map:OBJ,competitors:OBJ,campaigns:OBJ,
          decisions:{type:'array',items:{type:'object',required:['code','role','priority','metric','value','instruction','stopWhen','href']}}}},
        {type:'object',required:['schemaVersion','readOnly','month','monthToDate','simulation'],properties:{
          schemaVersion:{type:'integer'},readOnly:{const:true},month:{type:'string'},monthToDate:{type:'boolean'},
          simulation:{type:'object',required:['vertical','evidence','starter','basis','reply'],properties:{
            vertical:{enum:['services','realty']},evidence:OBJ,starter:OBJ,basis:{type:'string'},reply:{type:'string'}}}}}]}),400:ERR,403:ERR,404:ERR,503:ERR},
    } } } : {}),
    '/api/v1/projects/{id}/keywords': {
      get: { operationId: 'listKeywords', summary: 'Tracked keywords of a project', parameters: [idParam()], responses: ok('Keywords') },
      post: { operationId: 'addKeywords', summary: 'Add tracked keywords (plan keyword cap applies)', parameters: [idParam()], requestBody: { required: true, content: J({ type: 'object', required: ['keywords'], properties: { keywords: { type: 'array', items: { type: 'string' } }, location_code: { type: 'integer' }, device: { type: 'string', enum: ['desktop', 'mobile'] }, tags: { type: 'string' } } }) }, responses: ok('Added') },
    },
    '/api/v1/projects/{id}/rank-alerts': {
      get: { operationId: 'listRankAlerts', summary: 'Position-tracking alerts of a project and its alert rule (stored rows, $0)', parameters: [idParam(), { name: 'days', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Alerts'), 404: ERR } },
      put: { operationId: 'setRankAlertRule', summary: 'Set the alert rule: enabled, drop_threshold and gain_threshold (1-50 places). Owner or admin', parameters: [idParam()], requestBody: { required: true, content: J({ type: 'object', properties: { enabled: { type: 'boolean' }, drop_threshold: { type: 'integer', minimum: 1, maximum: 50 }, gain_threshold: { type: 'integer', minimum: 1, maximum: 50 } } }) }, responses: { ...ok('Rule'), 400: ERR, 403: ERR, 404: ERR } },
      delete: { operationId: 'disableRankAlerts', summary: 'Turn the project\'s rank alerts off (keeps the thresholds). Owner or admin', parameters: [idParam()], responses: { ...ok('Rule'), 403: ERR, 404: ERR } },
    },
    '/api/v1/locations': { get: { operationId: 'listLocations', summary: 'Location codes for projects and rank tracking ($0): the verified built-in list, or ?q= to search the cached DataForSEO list', parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }, { name: 'type', in: 'query', schema: { type: 'string' }, description: 'Comma list: City, County, Postal Code, Neighborhood, State, Country, ...' }, { name: 'engine', in: 'query', schema: { type: 'string', enum: ['google', 'bing'] } }, { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 100 } }], responses: ok('Locations') } },
    '/api/v1/tools': { get: { operationId: 'listTools', summary: `Every tool (${tools.length}) with its input schema and cost class`, parameters: [{ name: 'toolkit', in: 'query', schema: { type: 'string' } }], responses: ok('Tools') } },
    '/api/v1/tools/{toolkit}/{tool}/schema': { get: { operationId: 'getToolSchema', summary: 'Input schema and metadata for an enabled tool', parameters: ['toolkit', 'tool'].map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })), responses: { ...ok('Tool schema'), 404: ERR } } },
    '/api/v1/catalog': { get: {
      operationId: 'listReportCatalog', tags: ['catalog'], summary: 'Discover reports by catalog, toolkit and coverage status',
      description: 'Check reason for coverage limits. Permissions and required connections still apply.',
      parameters: [
        { name: 'catalog', in: 'query', schema: { type: 'string' } },
        { name: 'toolkit', in: 'query', schema: { type: 'string' } },
        { name: 'status', in: 'query', schema: reportStatus },
      ],
      responses: { ...ok('Report catalog', { type: 'object', required: ['catalogs', 'count', 'reports', 'next'], properties: {
        catalogs: { type: 'array', items: OBJ }, count: { type: 'integer', minimum: 0 },
        reports: { type: 'array', items: reportSummary }, next: { type: 'string' },
      } }), 400: ERR },
    } },
    '/api/v1/catalog/{report}/schema': { get: { operationId: 'getReportSchema', tags: ['catalog'], summary: 'Report parameters, output and cost estimate', parameters: [{ name: 'report', in: 'path', required: true, schema: { type: 'string' }, description: 'Report name from /api/v1/catalog (may contain one slash, e.g. seo/domain-overview)' }], responses: { ...ok('Schema'), 404: ERR } } },
    '/api/v1/catalog/{report}/execute': { post: { operationId: 'executeReport', tags: ['catalog'], summary: 'Run a report. No spend without run: true; dry_run: true returns the zero-spend quote; max_cost_usd caps the estimate.', parameters: [{ name: 'report', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: J({ type: 'object', additionalProperties: true, properties: { run: { type: 'boolean' }, dry_run: { type: 'boolean' }, max_cost_usd: { type: 'number' }, confirm: { type: 'boolean' }, display_limit: { type: 'integer' } } }) }, responses: { ...ok('Report data, cost and quote'), 404: ERR, 409: ERR, 422: ERR } } },
    '/api/v1/actions': { get: { operationId: 'listActions', summary: `Every form action (${actions.length}) with its gate class`, responses: ok('Actions') } },
    '/api/v1/actions/{path}': { post: { operationId: 'runAction', summary: 'Press a form button as the key user. publish needs confirm; spend needs run + confirm.', parameters: [{ name: 'path', in: 'path', required: true, schema: { type: 'string' }, description: 'The action path without the leading /, e.g. x/reports/12/send' }], requestBody: { content: J({ type: 'object', additionalProperties: true, properties: { run: { type: 'boolean' }, confirm: { type: 'boolean' } } }) }, responses: { ...ok('Result'), 409: ERR, 404: ERR } } },
    '/api/v1/jobs': {
      get: { operationId: 'listJobs', summary: 'Jobs of the workspace', parameters: ['state', 'type', 'limit'].map((n) => ({ name: n, in: 'query', schema: { type: n === 'limit' ? 'integer' : 'string' } })), responses: ok('Jobs') },
      post: { operationId: 'startJob', summary: 'Start a job (spend starters need run + confirm)', requestBody: { required: true, content: J({ type: 'object', required: ['type', 'project'], properties: { type: { type: 'string', enum: Object.keys(jobs) }, project: { type: 'integer' }, run: { type: 'boolean' }, confirm: { type: 'boolean' } } }) }, responses: { 202: { description: 'Queued', content: J(OBJ) }, ...ok('Already running'), 409: ERR } },
    },
    '/api/v1/jobs/{id}': { get: { operationId: 'getJob', summary: 'Job status and result', parameters: [idParam()], responses: { ...ok('Job'), 404: ERR } } },
    '/api/v1/field/measures': { get: { operationId: 'listFieldMeasures', tags: ['field'], summary: 'All roof measures and plan takeoffs of a project (filters: status, type, q). project defaults to the workspace first project', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'status', in: 'query', schema: { type: 'string', enum: ['draft', 'final'] } }, { name: 'type', in: 'query', schema: { type: 'string', enum: TYPE_KEYS } }, { name: 'q', in: 'query', schema: { type: 'string' } }], responses: { ...ok('measures, groups, plan_summary, kpis'), 403: ERR, 404: ERR } } },
    '/api/v1/field/measures/{id}': { get: { operationId: 'getFieldMeasure', tags: ['field'], summary: 'One measure: kind roof (facets, totals) or kind plan (pages, markups)', parameters: [idParam()], responses: { ...ok('Measure'), 403: ERR, 404: ERR } } },
    '/api/v1/field/measures/{id}/export.csv': { get: { operationId: 'exportFieldMeasureCsv', tags: ['field'], summary: 'Measure as CSV (roof totals and facets, or plan markups)', parameters: [idParam()], responses: { 200: { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/measures/{id}/export.pdf': { get: { operationId: 'exportFieldMeasurePdf', tags: ['field'], summary: 'Roof measure report PDF (a plan takeoff answers 400 plan_takeoff)', parameters: [idParam()], responses: { 200: { description: 'PDF', content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } } }, 400: ERR, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/jobs/{id}/measures': { post: { operationId: 'createFieldMeasure', tags: ['field'], summary: 'Start a measure on a job: draw or manual roof measure, or a plan takeoff from an uploaded PDF (source plan + document_id)', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { source: { type: 'string', enum: ['draw', 'manual', 'plan'], default: 'draw' }, document_id: { type: 'integer', description: 'Required for source plan: a PDF uploaded to the job.' } } }) }, responses: { 200: { description: 'Plan only: this document was already open; the existing measure comes back with created false.', content: J(OBJ) }, 201: { description: 'Created. Roof: measure_id, revision, status. Plan: measure_id, created, pages (a count), queued, raster_job.', content: J(OBJ) }, 400: ERR, 403: ERR, 404: ERR, ...STD } } },
    // plan-api-access: plan PDFs in and sheet images out, for AI apps (docs/API.md "Plan access for AI apps"). The upload link paths are public: the signed token in the path is the credential.
    '/api/v1/field/jobs/{id}/documents': { post: { operationId: 'uploadFieldPlanDocument', tags: ['field'], summary: 'Upload a PDF to a job (multipart field file; needs the write scope and jobs.edit). open_plan=true also opens it as a plan takeoff and queues its sheets', parameters: [idParam(), { name: 'open_plan', in: 'query', schema: { type: 'boolean' }, description: 'Also open the takeoff (also accepted as a form field).' }], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'A PDF: content type application/pdf, starts with %PDF-, up to FILE_MAX_MB (25).' }, open_plan: { type: 'boolean' } } } } } }, responses: { 200: { description: 'The same bytes were already on the job: that document comes back with deduped true.', content: J(OBJ) }, 201: { description: 'Stored. document_id, deduped false, job_id, name; with open_plan also measure_id, created, pages, queued, raster_job.', content: J(OBJ) }, 400: ERR, 403: ERR, 404: ERR, 409: ERR, 413: ERR, 415: ERR, 500: ERR, ...STD } } },
    '/api/v1/field/jobs/{id}/upload-link': { post: { operationId: 'makeFieldPlanUploadLink', tags: ['field'], summary: 'A 30 minute link that uploads a PDF to this job and opens the plan: POST a file to it, or open it in a browser. Not single use', parameters: [idParam()], requestBody: { content: J({ type: 'object' }) }, responses: { 200: { description: 'upload_url, expires_at, expires_in_seconds, job_id, job_code, post (a curl line), note', content: J(OBJ) }, 403: ERR, 404: ERR, 409: ERR, ...STD } } },
    '/api/v1/field/upload/{token}': {
      get: { operationId: 'planUploadPage', tags: ['field'], security: [], summary: 'The one-file upload page for an upload link (HTML, no-store). 401 invalid, 410 expired', parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'HTML form', content: { 'text/html': { schema: { type: 'string' } } } }, 401: ERR, 403: ERR, 404: ERR, 409: ERR, 410: ERR } },
      post: { operationId: 'planUploadViaLink', tags: ['field'], security: [], summary: 'Upload a PDF with an upload link (multipart field file). No key: the token is the credential and is checked before the body is read. Opens the plan; the answer has measure_id', parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } } } } }, responses: { 200: { description: 'Same bytes already on the job: deduped true, the existing document (and its plan, or a plan opened now)', content: J(OBJ) }, 201: { description: 'document_id, deduped, job_id, name, measure_id, created, pages, queued, raster_job', content: J(OBJ) }, 400: ERR, 401: ERR, 403: ERR, 404: ERR, 409: ERR, 410: ERR, 411: ERR, 413: ERR, 415: ERR, 429: ERR, 500: ERR } },
    },
    '/api/v1/conversations/upload/{token}': {
      put: { operationId: 'conversationUploadViaLink', tags: ['crm'], security: [], summary: 'Send the raw bytes of a message attachment to a signed upload link made by the crm/conversations tool (button upload-start). No key: the token is the credential. 401 invalid, 410 expired, 413 more bytes than announced', parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, responses: { 200: { description: 'Uploaded; now call upload-complete' }, 401: ERR, 410: ERR, 413: ERR } },
    },
    '/api/v1/field/plan/pages/{id}/image': { get: { operationId: 'getFieldPlanSheetImage', tags: ['field'], summary: 'A plan sheet (or a crop of it) as a JPEG; needs jobs.view. 404 not_ready until the page is rasterised. The X-Plan-Sheet header carries URL-encoded JSON (page_no, page_count, image_px, region_pt, sheet_size_pt, rotation, raster_px_per_pt, scale, pdf_scales)', parameters: [idParam(), { name: 'region', in: 'query', schema: { type: 'string', example: '0,0,300,200' }, description: 'x0,y0,x1,y1 in PDF points on the sheet as shown: origin top-left, y down, rotation applied. Clamped to the sheet. Default: the whole sheet.' }, { name: 'max_edge', in: 'query', schema: { type: 'integer', minimum: 64, maximum: 4000, default: 1568 }, description: 'Longest side in pixels. A crop is never enlarged past the stored sheet image.' }], responses: { 200: { description: 'JPEG', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } }, 400: ERR, 403: ERR, 404: ERR, 409: ERR, 500: ERR, ...STD } } },
    '/api/v1/reports': { get: { operationId: 'listReports', summary: 'Saved reports', responses: ok('Reports') } },
    '/api/v1/reports/{id}': { get: { operationId: 'getReport', summary: 'Report definition + latest stored snapshot (free)', parameters: [idParam()], responses: { ...ok('Report'), 404: ERR } } },
    '/api/v1/reports/{id}/run': { post: { operationId: 'runReport', summary: 'Render the report live (needs run: true; may spend)', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { run: { type: 'boolean' } } }) }, responses: { ...ok('Rendered'), 409: ERR } } },
    '/api/v1/reports/{id}/export.csv': { get: { operationId: 'exportReport', summary: 'Report CSV', parameters: [idParam()], responses: { 200: { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...STD } } },
    '/api/v1/reports/{id}/export.pdf': { get: { operationId: 'exportReportPdf', summary: 'Report as a server-made PDF', parameters: [idParam()], responses: { 200: { description: 'PDF', content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } } }, ...STD } } },
    '/api/v1/reports/{id}/export.xlsx': { get: { operationId: 'exportReportXlsx', summary: 'Report as an Excel workbook (one sheet per table)', parameters: [idParam()], responses: { 200: { description: 'XLSX', content: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { schema: { type: 'string', format: 'binary' } } } }, ...STD } } },
    // CompanyCam completion (2026-11-29): the field/photos REST API was live but undocumented. Every path
    // below is served by src/routes/field-photos.js; the Photo schema mirrors src/field/photos.js photoOut.
    '/api/v1/field/photos/upload': { post: { operationId: 'uploadFieldPhoto', tags: ['field'], summary: 'Upload a photo or video (multipart). client_uuid makes retries idempotent; the same bytes on the same job dedupe. EXIF fills taken_at/GPS/dimensions the client did not send (members only). projection/pair_id/pair_role carry 360 stills and dual-video pairs', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' }, description: 'Checked before the body is read when present' }], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['client_uuid', 'original'], properties: { client_uuid: { type: 'string', format: 'uuid' }, original: { type: 'string', format: 'binary', description: 'JPEG/PNG/WebP/GIF/HEIC image (25 MB) or MP4/MOV/WebM/3GP video (120 MB); magic bytes are sniffed, the declared type is not trusted' }, thumb: { type: 'string', format: 'binary', description: 'Optional JPEG thumbnail; the server makes one when absent' }, project: { type: 'integer' }, job_id: { type: 'integer' }, stage: { type: 'string', enum: ['before', 'during', 'after', 'damage', 'materials', 'other'] }, taken_at: { type: 'string', format: 'date-time' }, lat: { type: 'number' }, lng: { type: 'number' }, gps_accuracy_m: { type: 'number' }, caption: { type: 'string' }, caption_source: { type: 'string', enum: ['typed', 'voice', 'ai'] }, device: { type: 'string' }, checklist_item_id: { type: 'integer' }, folder_id: { type: 'integer' }, projection: { type: 'string', enum: ['equirect'], description: 'Marks a 360 (equirectangular) still; the server also detects GPano XMP / known 360 cameras when absent' }, pair_id: { type: 'string', format: 'uuid', description: 'Shared by the two clips of one dual-video recording' }, pair_role: { type: 'string', enum: ['front', 'rear'] }, distance_m: { type: 'number', description: 'LiDAR median distance to subject in metres (app-measured at capture; members only)' } } } } } }, responses: { 201: { description: 'Stored: { id, duplicate, match, upload_status, photo }', content: J(OBJ) }, 400: ERR, 403: ERR, 404: ERR, 413: ERR, 415: ERR, ...STD } } },
    '/api/v1/field/photos': { get: { operationId: 'listFieldPhotos', tags: ['field'], summary: 'Photos and videos of a project, newest first (cursor paging). Paired dual-video clips carry a dual partner summary', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'job_id', in: 'query', schema: { type: 'integer' } }, { name: 'stage', in: 'query', schema: { type: 'string' } }, { name: 'tag', in: 'query', schema: { type: 'string' } }, { name: 'q', in: 'query', schema: { type: 'string' } }, { name: 'cursor', in: 'query', schema: { type: 'integer' } }, { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } }, { name: 'include_trash', in: 'query', schema: { type: 'string', enum: ['only'] } }], responses: { ...ok('{ items: [Photo], next }'), 403: ERR } } },
    '/api/v1/field/photos/counts': { get: { operationId: 'fieldPhotoCounts', tags: ['field'], summary: 'Photo/video/comment counts per day for a date range', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'from', in: 'query', schema: { type: 'string' } }, { name: 'to', in: 'query', schema: { type: 'string' } }], responses: { ...ok('{ items }'), 403: ERR } } },
    '/api/v1/field/photos/{id}': {
      get: { operationId: 'getFieldPhoto', tags: ['field'], summary: 'One photo or video with its comments, before/after pair, job and dual partner', parameters: [idParam(), { name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Photo'), 403: ERR, 404: ERR } },
      patch: { operationId: 'updateFieldPhoto', tags: ['field'], summary: 'Edit a photo: caption, stage, move to a job, annotations, annotated thumb, 360 flag, dual pairing. Own photo or jobs.edit; revision-checked (409 on a stale revision)', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { revision: { type: 'integer' }, caption: { type: 'string' }, stage: { type: 'string', enum: ['before', 'during', 'after', 'damage', 'materials', 'other'] }, job_id: { type: 'integer' }, checklist_item_id: { type: 'integer' }, annotations: { type: 'array', items: OBJ }, annotated_thumb: { type: 'string', description: 'Base64 JPEG, 150 KB at most' }, projection: { type: ['string', 'null'], enum: ['equirect', null] }, pair_id: { type: ['string', 'null'], format: 'uuid' }, pair_role: { type: ['string', 'null'], enum: ['front', 'rear', null] } } }) }, responses: { ...ok('Photo'), 400: ERR, 403: ERR, 404: ERR, 409: ERR } },
      delete: { operationId: 'trashFieldPhoto', tags: ['field'], summary: 'Move a photo to the trash (restorable for 30 days). Own photo or jobs.edit', parameters: [idParam()], responses: { ...ok('Photo'), 403: ERR, 404: ERR } },
    },
    '/api/v1/field/photos/{id}/restore': { post: { operationId: 'restoreFieldPhoto', tags: ['field'], summary: 'Restore a trashed photo', parameters: [idParam()], responses: { ...ok('Photo'), 403: ERR, 404: ERR, 409: ERR } } },
    '/api/v1/field/photos/{id}/duplicate': { post: { operationId: 'duplicateFieldPhoto', tags: ['field'], summary: 'Duplicate a photo as a new row (optionally with a new caption)', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { caption: { type: 'string' } } }) }, responses: { ...ok('Photo'), 403: ERR, 404: ERR } } },
    '/api/v1/field/photos/{id}/thumb': { get: { operationId: 'getFieldPhotoThumb', tags: ['field'], summary: 'The photo thumbnail (metadata-stripped). ?annotated=1 serves the annotated copy', parameters: [idParam(), { name: 'annotated', in: 'query', schema: { type: 'string', enum: ['1', 'true'] } }], responses: { 200: { description: 'JPEG', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } }, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/photos/{id}/original': { get: { operationId: 'getFieldPhotoOriginal', tags: ['field'], summary: 'The original file, inline for image/video types or as an attachment; ?download=1 forces a download. Drive-mirrored originals redirect to the Drive URL', parameters: [idParam(), { name: 'download', in: 'query', schema: { type: 'string', enum: ['1'] } }], responses: { 200: { description: 'The file', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, 302: { description: 'Redirect to the Drive copy' }, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/photos/{id}/comments': {
      get: { operationId: 'listFieldPhotoComments', tags: ['field'], summary: 'Comments on a photo, oldest first', parameters: [idParam()], responses: { ...ok('{ items }'), 403: ERR, 404: ERR } },
      post: { operationId: 'commentOnFieldPhoto', tags: ['field'], summary: 'Comment on a photo; @mentions notify the mentioned users', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { body: { type: 'string' }, mentions: { type: 'array', items: { type: 'integer' } } } }) }, responses: { ...ok('Comment'), 400: ERR, 403: ERR, 404: ERR } },
    },
    '/api/v1/field/photos/{id}/comments/{commentId}': { delete: { operationId: 'deleteFieldPhotoComment', tags: ['field'], summary: 'Delete a comment (its author, or an owner/admin)', parameters: [idParam(), { name: 'commentId', in: 'path', required: true, schema: { type: 'integer' } }], responses: { ...ok('Deleted'), 403: ERR, 404: ERR } } },
    '/api/v1/field/photos/tag': { post: { operationId: 'tagFieldPhotos', tags: ['field'], summary: 'Add or remove tags on photos (ids + tag_ids; remove: true untags)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } }, tag_ids: { type: 'array', items: { type: 'integer' } }, remove: { type: 'boolean' } } }) }, responses: { ...ok('Updated photos'), 400: ERR, 403: ERR } } },
    '/api/v1/field/photos/move': { post: { operationId: 'moveFieldPhotos', tags: ['field'], summary: 'Move photos to another job (or to the inbox with job_id "none"). Needs jobs.edit', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } }, job_id: { type: ['integer', 'string'] } } }) }, responses: { ...ok('Moved photos'), 400: ERR, 403: ERR, 404: ERR } } },
    '/api/v1/field/photos/pair': { post: { operationId: 'pairFieldPhotos', tags: ['field'], summary: 'Make a before/after pair from two selected photos of one job', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { before_id: { type: 'integer' }, after_id: { type: 'integer' } } }) }, responses: { ...ok('Pair'), 400: ERR, 403: ERR, 404: ERR } } },
    '/api/v1/field/photos/purge': { post: { operationId: 'purgeFieldPhotoTrash', tags: ['field'], summary: 'Hard-delete trashed photos at least 30 days old. Admins only', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { olderThanDays: { type: 'integer', minimum: 30 } } }) }, responses: { ...ok('Purge result'), 400: ERR, 403: ERR } } },
    '/api/v1/field/photos/geofence': {
      get: { operationId: 'getFieldPhotoGeofence', tags: ['field'], summary: 'A job\'s Camera auto-filing radius', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'job_id', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Geofence'), 403: ERR, 404: ERR } },
      post: { operationId: 'setFieldPhotoGeofence', tags: ['field'], summary: 'Set a job\'s Camera auto-filing radius (meters). Needs jobs.edit', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { job_id: { type: 'integer' }, radius_m: { type: 'number' } } }) }, responses: { ...ok('Geofence'), 400: ERR, 403: ERR, 404: ERR } },
    },
    // Assistant Automations (migration 523): served by src/routes/field-photos.js. Internal actions only.
    '/api/v1/field/photo-automations': {
      get: { operationId: 'listFieldPhotoAutomations', tags: ['field'], summary: 'Assistant automation rules for this project. Needs jobs.view. Actions are internal only (tag, stage, job task, job note); there is no email, SMS or webhook action', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'createFieldPhotoAutomation', tags: ['field'], summary: 'Create an assistant automation rule. Needs jobs.edit', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { required: true, content: J({ type: 'object', required: ['name'], properties: { name: { type: 'string' }, trigger_event: { type: 'string', enum: ['photo_uploaded', 'photo_tagged'] }, trigger: { type: 'string', description: 'Alias of trigger_event' }, condition_stage: { type: 'string', enum: ['before', 'during', 'after', 'damage', 'materials', 'other'] }, condition_tag: { type: 'string' }, condition_work_type: { type: 'string' }, action_type: { type: 'string', enum: ['apply_tag', 'set_stage', 'create_task', 'create_note'] }, action: { type: 'string', description: 'Alias of action_type' }, action_tag: { type: 'string', description: 'Required when action_type is apply_tag' }, action_stage: { type: 'string', enum: ['before', 'during', 'after', 'damage', 'materials', 'other'], description: 'Required when action_type is set_stage' }, action_title: { type: 'string', description: 'Required when action_type is create_task or create_note' }, enabled: { type: 'boolean' } } }) }, responses: { ...ok('Rule'), 400: ERR, 403: ERR } },
    },
    '/api/v1/field/photo-automations/executions': { get: { operationId: 'listFieldPhotoAutomationExecutions', tags: ['field'], summary: 'Recent firings of assistant automation rules, newest first. Needs jobs.view', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } }], responses: { ...ok('{ items }'), 403: ERR } } },
    '/api/v1/field/photo-automations/{id}': {
      patch: { operationId: 'updateFieldPhotoAutomation', tags: ['field'], summary: 'Update an assistant automation rule. A field not sent keeps its stored value; the merged rule is checked whole. Needs jobs.edit', parameters: [idParam(), { name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { name: { type: 'string' }, trigger_event: { type: 'string', enum: ['photo_uploaded', 'photo_tagged'] }, condition_stage: { type: 'string' }, condition_tag: { type: 'string' }, condition_work_type: { type: 'string' }, action_type: { type: 'string', enum: ['apply_tag', 'set_stage', 'create_task', 'create_note'] }, action_tag: { type: 'string' }, action_stage: { type: 'string' }, action_title: { type: 'string' }, enabled: { type: 'boolean' } } }) }, responses: { ...ok('Rule'), 400: ERR, 403: ERR, 404: ERR } },
      delete: { operationId: 'deleteFieldPhotoAutomation', tags: ['field'], summary: 'Delete an assistant automation rule. Needs jobs.edit', parameters: [idParam(), { name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Deleted'), 403: ERR, 404: ERR } },
    },
    '/api/v1/field/scans': { post: { operationId: 'createFieldScan', tags: ['field'], summary: 'File a document scan on a job: pages (JPEG/PNG as base64 or data URLs) become one PDF on the job\'s Documents tab. ?format=pdf answers the PDF itself instead (nothing filed). Needs documents.edit to file', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'format', in: 'query', schema: { type: 'string', enum: ['pdf'] } }], requestBody: { content: J({ type: 'object', properties: { job_id: { type: 'integer' }, title: { type: 'string' }, pages: { type: 'array', items: { type: 'string' }, description: 'Base64 or data-URL page images' } } }) }, responses: { ...ok('Filed scan (name, pages) or the PDF'), 400: ERR, 403: ERR, 404: ERR, 413: ERR } } },
    '/api/v1/field/photos.zip': { get: { operationId: 'downloadFieldPhotosZip', tags: ['field'], summary: 'Bulk ZIP of photos (ids, or a job/stage/tag filter). Every file is a metadata-stripped copy (no EXIF/GPS); at most 500 photos / 1 GB', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'ids', in: 'query', schema: { type: 'string' }, description: 'Comma-separated photo ids' }, { name: 'job_id', in: 'query', schema: { type: 'integer' } }, { name: 'stage', in: 'query', schema: { type: 'string' } }, { name: 'tag', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'ZIP', content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } }, 400: ERR, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/job-files.zip': { get: { operationId: 'downloadFieldJobFilesZip', tags: ['field'], summary: 'ZIP of a job\'s files (photos and documents)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'job_id', in: 'query', schema: { type: 'integer' } }, { name: 'all', in: 'query', schema: { type: 'string' } }, { name: 'pick', in: 'query', schema: { type: 'string' } }, { name: 'group', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'ZIP', content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } }, 400: ERR, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/photo-inbox': { get: { operationId: 'fieldPhotoInbox', tags: ['field'], summary: 'Unfiled photos grouped by how they arrived (upload batches, Google Photos imports)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Inbox'), 403: ERR } } },
    '/api/v1/field/photo-inbox/autofile': { post: { operationId: 'autoFileFieldPhotos', tags: ['field'], summary: 'Auto-file a folder of unfiled photos to jobs by GPS/geofence (apply: false previews)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { folder_id: { type: 'integer' }, apply: { type: 'boolean' } } }) }, responses: { ...ok('Auto-file result'), 400: ERR, 403: ERR } } },
    '/api/v1/field/photo-folders': {
      get: { operationId: 'listFieldPhotoFolders', tags: ['field'], summary: 'Photo inbox folders', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'createFieldPhotoFolder', tags: ['field'], summary: 'Create an inbox folder', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { name: { type: 'string' } } }) }, responses: { ...ok('Folder'), 400: ERR, 403: ERR } },
    },
    '/api/v1/field/photo-folders/{id}': { patch: { operationId: 'updateFieldPhotoFolder', tags: ['field'], summary: 'Rename or archive an inbox folder. Needs jobs.edit', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { name: { type: 'string' }, archived: { type: 'boolean' } } }) }, responses: { ...ok('Folder'), 400: ERR, 403: ERR, 404: ERR } } },
    '/api/v1/field/gphotos': { get: { operationId: 'fieldGPhotosStatus', tags: ['field'], summary: 'Google Photos connection status for this login', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Status'), 403: ERR } } },
    '/api/v1/field/gphotos/sessions': { post: { operationId: 'startFieldGPhotosSession', tags: ['field'], summary: 'Start a Google Photos Picker session (needs_connect + connect_url when not connected)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { job_id: { type: 'integer' }, next: { type: 'string' } } }) }, responses: { ...ok('Session'), 400: ERR, 403: ERR } } },
    '/api/v1/field/gphotos/sessions/{id}': { get: { operationId: 'pollFieldGPhotosSession', tags: ['field'], summary: 'Poll a Picker session; the import starts when picking finishes', parameters: [idParam()], responses: { ...ok('Session'), 403: ERR, 404: ERR } } },
    '/api/v1/field/gphotos/account': { delete: { operationId: 'disconnectFieldGPhotos', tags: ['field'], summary: 'Disconnect Google Photos for this login', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Disconnected'), 403: ERR } } },
    '/api/v1/field/recap': { post: { operationId: 'setFieldRecap', tags: ['field'], summary: 'Opt this login in or out of the daily photo recap email', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { on: { type: 'boolean' } } }) }, responses: { ...ok('{ on, emails }'), 403: ERR } } },
    '/api/v1/field/tags': {
      get: { operationId: 'listFieldTags', tags: ['field'], summary: 'Photo tags of a project', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'upsertFieldTag', tags: ['field'], summary: 'Create or rename a photo tag', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { name: { type: 'string' } } }) }, responses: { ...ok('Tag'), 400: ERR, 403: ERR } },
    },
    '/api/v1/field/pairs': {
      get: { operationId: 'listFieldPhotoPairs', tags: ['field'], summary: 'Before/after pairs of a project (optionally one job)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'job_id', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'createFieldPhotoPair', tags: ['field'], summary: 'Pair two photos as before/after', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { before_photo_id: { type: 'integer' }, after_photo_id: { type: 'integer' } } }) }, responses: { ...ok('Pair'), 400: ERR, 403: ERR, 404: ERR } },
      delete: { operationId: 'removeFieldPhotoPair', tags: ['field'], summary: 'Remove a before/after pair (id in the body)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { id: { type: 'integer' } } }) }, responses: { ...ok('Removed'), 403: ERR, 404: ERR } },
    },
    '/api/v1/field/pairs/{id}': { delete: { operationId: 'removeFieldPhotoPairById', tags: ['field'], summary: 'Remove a before/after pair by id', parameters: [idParam()], responses: { ...ok('Removed'), 403: ERR, 404: ERR } } },
    '/api/v1/field/share-links': {
      get: { operationId: 'listFieldShareLinks', tags: ['field'], summary: 'Photo share links of a project', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'createFieldShareLink', tags: ['field'], summary: 'Create a share link (gallery or upload) for a set of photos or a job', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', additionalProperties: true, properties: { kind: { type: 'string' }, photo_ids: { type: 'array', items: { type: 'integer' } }, job_id: { type: 'integer' }, title: { type: 'string' } } }) }, responses: { ...ok('Share link'), 400: ERR, 403: ERR } },
      delete: { operationId: 'revokeFieldShareLink', tags: ['field'], summary: 'Revoke a share link (id in the body)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { id: { type: 'integer' } } }) }, responses: { ...ok('Revoked'), 403: ERR, 404: ERR } },
    },
    '/api/v1/field/share-links/{id}': { delete: { operationId: 'revokeFieldShareLinkById', tags: ['field'], summary: 'Revoke a share link by id', parameters: [idParam()], responses: { ...ok('Revoked'), 403: ERR, 404: ERR } } },
    '/api/v1/field/photo-reports': {
      get: { operationId: 'listFieldPhotoReports', tags: ['field'], summary: 'Photo reports of a project', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'createFieldPhotoReport', tags: ['field'], summary: 'Create a photo report from a set of photos', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', additionalProperties: true, properties: { title: { type: 'string' }, photo_ids: { type: 'array', items: { type: 'integer' } }, job_id: { type: 'integer' } } }) }, responses: { ...ok('Report'), 400: ERR, 403: ERR } },
      patch: { operationId: 'updateFieldPhotoReport', tags: ['field'], summary: 'Update a photo report (id in the body)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', additionalProperties: true, properties: { id: { type: 'integer' } } }) }, responses: { ...ok('Report'), 400: ERR, 403: ERR, 404: ERR } },
    },
    '/api/v1/field/photo-reports/{id}': {
      get: { operationId: 'getFieldPhotoReport', tags: ['field'], summary: 'One photo report', parameters: [idParam()], responses: { ...ok('Report'), 403: ERR, 404: ERR } },
      patch: { operationId: 'updateFieldPhotoReportById', tags: ['field'], summary: 'Update a photo report', parameters: [idParam()], requestBody: { content: J({ type: 'object', additionalProperties: true }) }, responses: { ...ok('Report'), 400: ERR, 403: ERR, 404: ERR } },
    },
    '/api/v1/field/photo-reports/{id}/pdf': { get: { operationId: 'getFieldPhotoReportPdf', tags: ['field'], summary: 'A photo report as a PDF (the photos visible to this login)', parameters: [idParam()], responses: { 200: { description: 'PDF', content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } } }, 403: ERR, 404: ERR, ...STD } } },
    '/api/v1/field/photo-reports/{id}/render': { post: { operationId: 'renderFieldPhotoReport', tags: ['field'], summary: 'Finalize a photo report: returns the report, its PDF URL and its public page URL', parameters: [idParam()], requestBody: { content: J({ type: 'object', properties: { pdf_drive_id: { type: 'string' } } }) }, responses: { ...ok('{ report, pdf, page_url, print_url }'), 403: ERR, 404: ERR } } },
    '/api/v1/field/snippets': {
      get: { operationId: 'listFieldSnippets', tags: ['field'], summary: 'Report text snippets of a project', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('{ items }'), 403: ERR } },
      post: { operationId: 'upsertFieldSnippet', tags: ['field'], summary: 'Create or update a report snippet', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', additionalProperties: true, properties: { name: { type: 'string' }, body: { type: 'string' } } }) }, responses: { ...ok('Snippet'), 400: ERR, 403: ERR } },
      delete: { operationId: 'removeFieldSnippet', tags: ['field'], summary: 'Remove a snippet (id in the body)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { content: J({ type: 'object', properties: { id: { type: 'integer' } } }) }, responses: { ...ok('Removed'), 403: ERR, 404: ERR } },
    },
    '/api/v1/field/snippets/{id}': { delete: { operationId: 'removeFieldSnippetById', tags: ['field'], summary: 'Remove a snippet by id', parameters: [idParam()], responses: { ...ok('Removed'), 403: ERR, 404: ERR } } },
    '/api/v1/looker/datasets': { get: { operationId: 'lookerDatasets', summary: 'Looker Studio connector: datasets and fields (read-only, stored data, $0)', responses: ok('Datasets') } },
    '/api/v1/looker/schema': { get: { operationId: 'lookerSchema', summary: 'Looker Studio connector: field definitions of one dataset', parameters: [{ name: 'dataset', in: 'query', required: true, schema: { type: 'string' } }], responses: { ...ok('Schema'), 404: ERR } } },
    '/api/v1/looker/data': { get: { operationId: 'lookerData', summary: 'Looker Studio connector: rows of one dataset for a project and date range (paged, stored data, $0)', parameters: [{ name: 'dataset', in: 'query', required: true, schema: { type: 'string' } }, { name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'start', in: 'query', schema: { type: 'string' } }, { name: 'end', in: 'query', schema: { type: 'string' } }, { name: 'fields', in: 'query', schema: { type: 'string' } }, { name: 'limit', in: 'query', schema: { type: 'integer' } }, { name: 'offset', in: 'query', schema: { type: 'integer' } }], responses: { ...ok('Rows'), 400: ERR } } },
    '/api/v1/connectors': { get: { operationId: 'connectors', summary: 'Connector status (presence only)', responses: ok('Connectors') } },
    '/api/v1/usage': { get: { operationId: 'usage', summary: 'Plan caps and data spend', responses: ok('Usage') } },
    '/api/v1/playbook': { get: { operationId: 'playbook', summary: 'The outrank playbook (data/playbook.json)', responses: ok('Playbook') } },
    '/api/v1/tasks': {
      get: { operationId: 'listTasks', summary: 'This week\'s tasks for a project', parameters: [{ name: 'project', in: 'query', required: true, schema: { type: 'integer' } }, { name: 'week', in: 'query', schema: { type: 'string', format: 'date' } }], responses: ok('Tasks') },
      post: { operationId: 'addTask', summary: 'Add a weekly task (max 5 per project per week)', requestBody: { required: true, content: J({ type: 'object', required: ['project', 'change'], properties: { project: { type: 'integer' }, change: { type: 'string' }, page: { type: 'string' }, keyword: { type: 'string' }, effect: { type: 'string' }, owner: { type: 'string' }, gate: { type: 'string' }, score: { type: 'number' } } }) }, responses: { 201: { description: 'Added', content: J(OBJ) }, 400: ERR, ...STD } },
    },
    '/api/v1/tasks/{id}': { patch: { operationId: 'setTaskStatus', summary: 'Set a task status', parameters: [idParam()], requestBody: { required: true, content: J({ type: 'object', properties: { status: { type: 'string', enum: ['planned', 'doing', 'done', 'dropped'] } } }) }, responses: ok('Updated') } },
  };

  // GHL parity W5.6 (GHL-238): the media library upload and list (src/api/media-api.js). Listed only when CRM_MEDIA_LIBRARY=1, so the spec is unchanged with the flag off.
  if (config.crm.mediaLibrary) {
    paths['/api/v1/crm/media'] = {
      get: { operationId: 'listMediaLibrary', tags: ['crm'], summary: 'Live files of the media library of one project (CRM_MEDIA_LIBRARY)', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }, { name: 'kind', in: 'query', schema: { type: 'string', enum: ['image', 'video', 'audio', 'document', 'font'] } }], responses: { 200: { description: 'files: id, kind, filename, mime, bytes, source, created_at', content: J(OBJ) }, 403: ERR, 404: ERR, ...STD } },
      post: { operationId: 'uploadMediaFile', tags: ['crm'], summary: 'Upload one file to the media library (write scope). Multipart field "file", or JSON {filename, content_base64}. Types: images, video, audio, documents, fonts; the bytes must match the extension', parameters: [{ name: 'project', in: 'query', schema: { type: 'integer' } }], requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } } }, 'application/json': { schema: { type: 'object', required: ['filename', 'content_base64'], properties: { filename: { type: 'string' }, content_base64: { type: 'string', description: 'About 1.4 MB of file at most (the JSON body limit is 2 MB).' } } } } } }, responses: { 201: { description: 'id, kind, filename, mime, bytes, sha256, source', content: J(OBJ) }, 400: ERR, 403: ERR, 404: ERR, 413: ERR, ...STD } },
    };
  }
  // GoHighLevel-compatible CRM (src/api/ghl.js): GHL v2 paths and shapes over the native CRM.
  for (const r of ghl) {
    const p = r.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const params = [...p.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const op = `ghl_${r.method.toLowerCase()}_${p.replace(/^\/api\/v1\/ghl\//, '').replace(/[^a-z0-9]+/gi, '_').replace(/_+$/, '')}`;
    paths[p] = paths[p] || {};
    paths[p][r.method.toLowerCase()] = { operationId: op, tags: ['ghl'], summary: `GHL-compatible ${r.method} ${p.replace('/api/v1/ghl', '')} (${r.cls === 'write' ? 'write scope, audited' : 'read'})`, parameters: params.length ? params : undefined, requestBody: r.method === 'GET' ? undefined : { content: J(OBJ) }, responses: { ...ok('GHL-shaped JSON'), 403: ERR, 404: ERR } };
  }

  for (const t of tools) {
    const opBase = t.key.replace(/[^a-z0-9]+/gi, '_');
    const queryParams = Object.entries(t.input_schema.properties).filter(([k, s]) => s.type !== 'object' && !['run', 'confirm', 'action'].includes(k)).map(([k, s]) => ({ name: k, in: 'query', schema: s.type === 'array' ? { type: 'string', description: 'comma-separated' } : s }));
    paths[t.endpoint] = {
      get: { operationId: `${opBase}_read`, tags: [t.toolkit], summary: `${t.title} (read-only, never spends)`, description: `${t.description} Source: ${t.source}. Cost class: ${t.cost_class}.`, parameters: queryParams, responses: { ...ok('Tool view model', { $ref: '#/components/schemas/ToolResult' }), 404: ERR } },
      post: { operationId: opBase, tags: [t.toolkit], summary: t.title, description: `${t.description} Source: ${t.source}. Cost class: ${t.cost_class}. Paid calls only with "run": true.`, requestBody: { content: J(t.input_schema) }, responses: { ...ok('Tool view model', { $ref: '#/components/schemas/ToolResult' }), 404: ERR } },
    };
    paths[`${t.endpoint}/export.csv`] = { get: { operationId: `${opBase}_csv`, tags: [t.toolkit], summary: `${t.title} table as CSV`, parameters: [...queryParams, { name: 'table', in: 'query', schema: { type: 'integer', default: 0 } }], responses: { 200: { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, 404: ERR, ...STD } } };
  }

  return {
    openapi: '3.1.0',
    info: { title: 'RankHub API', version, description: 'Every RankHub tool, project, job, report and form action as JSON. Bearer rh_ keys from Settings > API keys. Reads never spend; "run": true allows paid calls inside the plan caps; "confirm": true is required to publish or send. MCP: POST /mcp (same key).' },
    servers: [{ url: server }],
    security: [{ bearer: [] }],
    tags: [...new Set(['catalog', 'ghl', ...tools.map((t) => t.toolkit)])].map((name) => ({ name })),
    components: {
      securitySchemes: {
        bearer:{type:'http',scheme:'bearer',bearerFormat:'rh_...'},
        browserSession:{type:'apiKey',in:'cookie',name:'rh_session'},
        csrfCookie:{type:'apiKey',in:'cookie',name:'rh_csrf'},
        deviceBearer:{type:'http',scheme:'bearer',bearerFormat:'rhd_...'},
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } }, required: ['error'] },
        Photo: {
          type: 'object',
          description: 'A field photo or video (src/field/photos.js photoOut). Blobs are never inlined: thumb_url serves the stripped thumbnail, /original serves the file.',
          properties: {
            id: { type: 'integer' }, job_id: { type: ['integer', 'null'] }, kind: { type: 'string', enum: ['photo', 'video'] },
            stage: { type: 'string', enum: ['before', 'during', 'after', 'damage', 'materials', 'other'] },
            taken_at: { type: ['string', 'null'], format: 'date-time' }, lat: { type: ['number', 'null'] }, lng: { type: ['number', 'null'] }, gps_accuracy_m: { type: ['number', 'null'] },
            width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] }, bytes: { type: ['integer', 'null'] }, mime: { type: ['string', 'null'] },
            caption: { type: ['string', 'null'] }, caption_source: { type: ['string', 'null'], enum: ['typed', 'voice', 'ai', null] },
            projection: { type: ['string', 'null'], enum: ['equirect', null], description: 'equirect = a 360 photo' },
            pair_id: { type: ['string', 'null'], format: 'uuid', description: 'Shared by the two clips of one dual-video recording' },
            pair_role: { type: ['string', 'null'], enum: ['front', 'rear', null] },
            distance_m: { type: ['number', 'null'], description: 'LiDAR median distance to subject in metres, when the app measured one at capture' },
            dual: { type: 'object', description: 'Present on paired clips', properties: { pair_id: { type: 'string' }, role: { type: ['string', 'null'] }, partner_id: { type: ['integer', 'null'] }, partner_role: { type: ['string', 'null'] } } },
            tags: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } } },
            has_thumb: { type: 'boolean' }, has_annotated: { type: 'boolean' }, thumb_url: { type: 'string' },
            upload_status: { type: 'string' }, revision: { type: 'integer' }, created_at: { type: 'string' }, deleted_at: { type: ['string', 'null'] },
          },
          additionalProperties: true,
        },
        ToolResult: {
          type: 'object',
          properties: {
            tool: { type: 'string' }, title: { type: 'string' }, state: { type: 'string', enum: ['ok', 'empty', 'needs', 'error', 'collecting', 'spend_gate'] },
            message: { type: 'string' }, kpis: { type: 'array', items: OBJ }, tables: { type: 'array', items: OBJ }, charts: { type: 'array', items: OBJ },
            source: { type: 'object', properties: { name: { type: ['string', 'null'] }, fetched_at: { type: ['string', 'null'] }, cost_usd: { type: ['number', 'null'] }, cached: { type: ['boolean', 'null'] } } },
            fetched_at: { type: 'string' },
            spend: { type: 'object', properties: { run: { type: 'boolean' }, cost_class: { type: 'string' }, blocked: { type: 'array', items: OBJ } } },
          },
          additionalProperties: true,
        },
      },
    },
    paths,
    'x-actions': actions,
  };
}
