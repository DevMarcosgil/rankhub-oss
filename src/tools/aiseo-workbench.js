import { manageFaqBank, FAQ_BANK_MAX_BYTES, FAQ_BANK_MAX_ROWS } from '../seo/aiseo-faq-bank.js';
import { buildReputationIncident } from '../seo/aiseo-reputation-incident.js';
import { planCitationBackups } from '../seo/aiseo-citation-backup.js';
import { buildSeasonalContentCalendar } from '../seo/aiseo-seasonal-calendar.js';
import { reviewEngineChanges } from '../seo/aiseo-engine-changes.js';
import { registerTool } from './registry.js';
import { analyzeAnswerVisibility, analyzeLinkableAssets } from '../seo/aiseo-site-evidence.js';
import { engineDiversification, trafficLossScenario } from '../seo/aiseo-visibility-scenario.js';
import { prepareContentProvenance, PROVENANCE_LIMITS } from '../seo/aiseo-content-provenance.js';
import { estimatePriceEvidence, priceMoney, PRICE_UNITS } from '../seo/aiseo-local-data.js';
import { reviewCitationPair, scoreCrossSurface, CITATION_TEXT_FIELDS, CROSS_SURFACES } from '../seo/aiseo-citation-review.js';
import { buildProofLibrary, rankCustomerQuestions } from '../seo/aiseo-first-party.js';
import { summarizeSourceReport, SOURCE_REPORTS } from '../seo/aiseo-source-report.js';
import {
  DISCOVERY_FIELDS, DISCOVERY_SURFACES, VOICE_ASSISTANTS, VOICE_QUESTIONS, reviewDiscoverySurfaces,
} from '../seo/aiseo-discovery-review.js';
import { REPUTATION_FIELDS, reviewReputation } from '../seo/aiseo-reputation-review.js';
import { draftEvidenceGuide, GUIDE_CHOICES } from '../seo/aiseo-evidence-guides.js';
import { OWNED_EVIDENCE_FIELDS, reviewOwnedEvidence } from '../seo/aiseo-owned-evidence.js';
import { OUTREACH_PACKETS, OUTREACH_LIMITS, prepareOutreachPacket } from '../seo/aiseo-outreach-packet.js';

const TABS = Object.freeze([
  'assets', 'answers', 'engines', 'scenario', 'calendar', 'changes', 'backups', 'incident',
  'faq', 'provenance', 'price', 'citation', 'coverage', 'questions', 'proof', 'source-report',
  'discovery', 'reputation', 'guides', 'outreach', 'owned',
]);
const MAX_HTML = 256 * 1024;
export const ASSET_CHOICES = [['data', 'Original data'], ['tool', 'Interactive tool'], ['guide', 'Reference guide']];
export const ENGINE_CHOICES = [
  ['google-ai', 'Google AI'], ['chatgpt', 'ChatGPT'], ['copilot', 'Bing / Copilot'],
  ['apple', 'Apple'], ['perplexity', 'Perplexity'], ['voice', 'Voice'],
];

const MAX_INPUT = 16000;
const CALENDAR_ROWS = 6;
const CHANGE_ROWS = 6;
const BACKUP_ROWS = 6;
const blank = (v) => typeof v !== 'string' || v.trim() === '';
const number = (v) => blank(v) ? undefined : Number(v);
const field = (body, name, size = MAX_INPUT) => {
  const v = Object.hasOwn(body, name) ? body[name] : undefined;
  if (v == null) return '';
  if (typeof v !== 'string' || Buffer.byteLength(v, 'utf8') > size) throw new Error('That field is too large or not valid text.');
  return v;
};

const initial = {state:'ok', view:'aiseo-workbench', source:{name:'Evidence you enter; no live checks or outside calls'}};

export async function aiseoWorkbench({ req, project }) {
  const queryTab = req.query?.tab;
  const body = req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : null;
  const requested = body?.tab ?? queryTab;
  const tab = TABS.includes(requested) ? requested : 'assets';
  const vm = { ...initial, extra:{tab, fields:{}, result:null, error:null, engineChoices:ENGINE_CHOICES, assetChoices:ASSET_CHOICES, calendarRows:CALENDAR_ROWS, changeRows:CHANGE_ROWS, backupRows:BACKUP_ROWS, faqMaxRows:FAQ_BANK_MAX_ROWS} };
  if (tab === 'price') vm.extra.priceUnits = PRICE_UNITS;
  if (tab === 'citation') vm.extra.citationFields = CITATION_TEXT_FIELDS;
  if (tab === 'coverage') vm.extra.crossSurfaces = CROSS_SURFACES;
  if (tab === 'source-report') {
    vm.extra.reportChoices = Object.entries(SOURCE_REPORTS).map(([key, { title, columns }]) => ({ key, title, columns }));
  }
  if (tab === 'discovery') {
    vm.extra.discovery = {
      discoverySurfaces: DISCOVERY_SURFACES, voiceAssistants: VOICE_ASSISTANTS, voiceQuestions: VOICE_QUESTIONS,
    };
  }
  if (tab === 'guides') vm.extra.guideChoices = GUIDE_CHOICES;
  if (tab === 'outreach') {
    vm.extra.outreachPackets = OUTREACH_PACKETS;
    const kind = req.query?.outreachKind;
    if (!body && OUTREACH_PACKETS.some(packet => packet.key === kind)) vm.extra.fields.outreachKind = kind;
  }
  // AI-SEO Parity #4 (Demand Desk): fan-out coverage from stored ai_run sub-queries.
  try {
    if (project && req.auth?.workspace?.id) {
      const { listStoredFanoutQueries, buildFanoutCoverageReport } = await import('../seo/aiseo-query-fanout.js');
      const rows = await listStoredFanoutQueries({ workspaceId: req.auth.workspace.id, projectId: project.id });
      if (rows.length) vm.extra.fanoutReport = buildFanoutCoverageReport(rows, [], { brandName: project.name });
    }
  } catch { /* the fan-out panel is additive */ }
  if (!project || !body || body.action !== 'analyze') return vm;
  const { extra } = vm;
  const fields = extra.fields;
  try {
    switch (tab) {
      case 'assets': {
        const assets = [];
        for (const [kind] of ASSET_CHOICES) {
          const asset = {kind};
          for (const key of ['title','url','evidence']) {
            const name = kind + '_' + key;
            fields[name] = asset[key] = field(body, name, 1000);
          }
          if (!['title','url','evidence'].every(key => blank(asset[key]))) assets.push(asset);
        }
        fields.reviewed = field(body, 'reviewed', 4);
        if (fields.reviewed !== '1') {
          extra.error = 'Review all three categories before scoring. Blank rows mean no documented asset was found.';
          return vm;
        }
        extra.result = analyzeLinkableAssets({ assets });
        break;
      }
      case 'answers': {
        // Do not return pasted source in tool JSON or render it in the browser.
        const html = field(body, 'html', MAX_HTML);
        fields.expected = field(body, 'expected', 4000);
        const expected = fields.expected.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        extra.result = analyzeAnswerVisibility({ html, expected });
        break;
      }
      case 'engines': {
        for (const key of ['metric','cohort']) fields[key] = field(body, key, 180);
        const expectedEngines = [];
        const surfaces = [];
        for (const [engine, label] of ENGINE_CHOICES) {
          const data = {};
          for (const key of ['use','ratePct','sampleSize','source','asOf']) {
            const name = engine + '_' + key;
            fields[name] = data[key] = field(body, name, 180);
          }
          if (data.use !== '1') continue;
          expectedEngines.push(engine);
          if ([data.ratePct, data.sampleSize, data.source, data.asOf].every(blank)) continue;
          surfaces.push({engine, label, ...data, metric:fields.metric, cohort:fields.cohort});
        }
        extra.result = engineDiversification(surfaces, { expectedEngines });
        break;
      }
      case 'calendar': {
        for (const key of ['trade', 'region']) fields[key] = field(body, key, 180);
        const triggers = [];
        for (let index = 0; index < CALENDAR_ROWS; index++) {
          const row = {};
          for (const key of ['label','date','leadDays','source','action']) {
            const name = 'calendar_' + index + '_' + key;
            fields[name] = row[key] = field(body, name, 600);
          }
          if (Object.values(row).every(blank)) continue;
          row.leadDays = number(row.leadDays);
          triggers.push(row);
        }
        extra.result = buildSeasonalContentCalendar({trade:fields.trade,region:fields.region,triggers});
        break;
      }
      case 'changes': {
        fields.month = field(body, 'month', 10);
        const entries = [];
        for (let index = 0; index < CHANGE_ROWS; index++) {
          const row = {};
          for (const key of ['engine','date','observed','category','sourceUrl','sourceTitle','reviewedOn','method','summary','verificationUrl','verificationAccessedOn']) {
            const name = 'change_' + index + '_' + key;
            fields[name] = row[key] = field(body, name, 1200);
          }
          if (Object.values(row).every(blank)) continue;
          const item = { id:String(index + 1), engine:row.engine, date:row.date, observed:row.observed, category:row.category || 'other',
            source:{url:row.sourceUrl,title:row.sourceTitle} };
          if (![row.reviewedOn,row.method,row.summary,row.verificationUrl,row.verificationAccessedOn].every(blank)) {
            item.verification = {reviewedOn:row.reviewedOn,method:row.method,summary:row.summary,source:{url:row.verificationUrl,accessedOn:row.verificationAccessedOn || undefined}};
          }
          entries.push(item);
        }
        extra.result = reviewEngineChanges(entries, {month:fields.month});
        break;
      }
      case 'backups': {
        const rows = [];
        for (let index = 0; index < BACKUP_ROWS; index++) {
          const row = {};
          for (const key of ['engine', 'prompt', 'observedOn', 'primaryUrl', 'backupUrl', 'matchEvidence', 'nextAction']) {
            const name = 'backup_' + index + '_' + key;
            fields[name] = row[key] = field(body, name, 1000);
          }
          if (!Object.values(row).every(blank)) rows.push(row);
        }
        extra.result = planCitationBackups({domain:project.domain, rows});
        break;
      }
      case 'incident': {
        for (const [key, size] of [['kind',20],['observedOn',10],['surface',580],['problem',4000],['evidence',3200],['owner',480],['verifiedFact',2000],['verificationSource',2000]]) {
          fields[key] = field(body, key, size);
        }
        extra.result = buildReputationIncident(fields);
        break;
      }
      case 'faq': {
        for (const [key, size] of [['faqBank',FAQ_BANK_MAX_BYTES],['faqAction',15],['faqExistingQuestion',240],['faqQuestion',240],['faqAnswer',1350],['faqEvidence',300]]) {
          fields[key] = field(body, key, size);
        }
        extra.result = manageFaqBank({
          projectId:project.id, serialized:fields.faqBank, action:fields.faqAction || 'review',
          existingQuestion:fields.faqExistingQuestion,
          entry:{question:fields.faqQuestion, answer:fields.faqAnswer, evidence:fields.faqEvidence},
        });
        if (extra.result.status === 'faq-ready') {
          fields.faqBank = extra.result.bankJson;
          for (const key of ['faqExistingQuestion','faqQuestion','faqAnswer','faqEvidence']) fields[key] = '';
        }
        break;
      }
      case 'provenance': {
        for (const [key, size] of Object.entries(PROVENANCE_LIMITS)) fields[key] = field(body, key, size * 4);
        extra.result = prepareContentProvenance({ domain: project.domain, fields });
        break;
      }
      case 'price': {
        for (const [key, size] of [['service',400],['city',400],['unit',20],['start',10],['end',10],
          ['source',960],['reviewed',1],['quantity',9]]) fields[key] = field(body, key, size);
        extra.result = estimatePriceEvidence({ ...fields, observations:field(body, 'observations', 16000) });
        if (extra.result.scaled) {
          extra.result.calculatorDisplay = Object.fromEntries(Object.entries(extra.result.scaled)
            .map(([key, cents]) => [key, priceMoney(cents)]));
        }
        break;
      }
      case 'citation': {
        for (const [key, , size] of CITATION_TEXT_FIELDS) fields[key] = field(body, key, size * 4);
        for (const key of ['before','after','beforeState','afterState','reviewed','visitsBefore','visitsAfter']) {
          fields[key] = field(body, key, 10);
        }
        extra.result = reviewCitationPair(fields, project.domain);
        break;
      }
      case 'coverage': {
        fields.cohort = field(body, 'cohort', 960);
        const rows = CROSS_SURFACES.map(([key]) => [key, ...['success','count','source'].map((suffix) => {
          const name = key + '_' + suffix;
          return fields[name] = field(body, name, suffix === 'source' ? 1280 : 9);
        })].join('\t'));
        extra.result = scoreCrossSurface({ cohort:fields.cohort, checks:rows.join('\n') });
        break;
      }
      case 'questions': {
        for (const [key, size] of [['kind',10],['source',960],['period',480],['reviewed',1]]) {
          fields[key] = field(body, key, size);
        }
        extra.result = rankCustomerQuestions({ ...fields, excerpts:field(body, 'excerpts', 24000) });
        break;
      }
      case 'proof': {
        fields.query = field(body, 'query', 480);
        fields.reviewed = field(body, 'reviewed', 1);
        extra.result = buildProofLibrary({ ...fields, records:field(body, 'records', 24000) });
        break;
      }
      case 'source-report': {
        for (const [key, size] of [['type',20],['place',480],['source',960],['limitations',1280],['start',10],['end',10],['reviewed',1]]) {
          fields[key] = field(body, key, size);
        }
        extra.result = summarizeSourceReport({ ...fields, rows:field(body, 'rows', 16000) });
        break;
      }
      case 'discovery':
      case 'reputation': {
        const specs = tab === 'discovery' ? DISCOVERY_FIELDS : REPUTATION_FIELDS;
        for (const [key, size] of Object.entries(specs)) fields[key] = field(body, key, size);
        extra.result = tab === 'discovery' ? reviewDiscoverySurfaces(fields, project) : reviewReputation(fields, project);
        break;
      }
      case 'guides': {
        for (const [key, size] of [['kind',12],['title',480],['geography',480],['intro',2400],['reviewed',1]]) {
          fields[key] = field(body, key, size);
        }
        extra.result = draftEvidenceGuide({ ...fields, entries:field(body, 'entries', 20000) });
        break;
      }
      case 'outreach': {
        for (const [key, size] of Object.entries(OUTREACH_LIMITS)) fields[key] = field(body, key, size * 4);
        extra.result = prepareOutreachPacket({ fields, projectName:project.name });
        break;
      }
      case 'owned': {
        for (const [key, size] of Object.entries(OWNED_EVIDENCE_FIELDS)) fields[key] = field(body, key, size);
        extra.result = reviewOwnedEvidence(fields, project);
        break;
      }
      case 'scenario': {
        for (const key of ['affectedVisits','unaffectedVisits','affectedLeads','unaffectedLeads','source','period','unit','lossPct']) fields[key] = field(body, key, 200);
        const baseline = { source:fields.source, period:fields.period, unit:fields.unit || 'sessions' };
        for (const key of ['affectedVisits','unaffectedVisits','affectedLeads','unaffectedLeads']) baseline[key] = number(fields[key]);
        extra.result = trafficLossScenario(baseline, { lossPct: number(fields.lossPct) });
        break;
      }
    }
  } catch (e) {
    extra.error = 'Check the fields and evidence format, then try again.';
  }
  return vm;
}

registerTool('seo/ai-evidence-workbench', aiseoWorkbench);
