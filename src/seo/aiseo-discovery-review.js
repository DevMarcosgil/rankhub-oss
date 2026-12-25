export const VOICE_ASSISTANTS = [
  ['siri', 'Siri'], ['alexa', 'Alexa'], ['google', 'Google Assistant or Gemini'],
];
export const VOICE_QUESTIONS = 10;

export const DISCOVERY_SURFACES = [
  ['Bing Webmaster Tools', 'Verify the project and check an actual indexed URL.'],
  ['IndexNow', 'Check a submitted URL and retain the dated receipt.'],
  ['Bing Places', 'Check ownership and compare the public listing with the business record.'],
  ['Copilot', 'Repeat a local hiring prompt and record named businesses and any sources.'],
  ['DuckDuckGo', 'Check the exact query or place result. Keep separate evidence for Bing and Apple listings.'],
  ['Brave Search', 'Check the actual indexed result and the site’s public crawl rules.'],
  ['Meta AI', 'Record the answer and compare the public Facebook and Instagram profiles.'],
  ['Grok', 'Record brand treatment in an actual answer.'],
  ['X', 'Record brand treatment in a public search result.'],
  ['Apple Business Connect', 'Review ownership, hours, services, photos and showcases.'],
  ['Apple Maps', 'Check the public listing, current photo and available ratings or review surfaces.'],
  ['CarPlay', 'When parked, repeat a local place search and record the displayed listing.'],
  ['Android Auto', 'When parked, repeat the same place search and record the displayed listing.'],
  ['Siri facts', 'Compare spoken hours, phone and services with an owned source.'],
  ['Alexa facts', 'Compare spoken hours, phone and services with an owned source.'],
  ['WhatsApp', 'Check public business information and the business contact entry point.'],
  ['Apple Messages', 'Check public business information and the Messages entry point.'],
];

export const DISCOVERY_FIELDS = Object.freeze({
  quarter: 12, market: 640, brandAliases: 840, voiceDate: 10, voiceDevices: 1200, voiceEvidence: 2000,
  surfaceLog: 16000, youtubeContext: 1600, youtubeLog: 16000,
  ...Object.fromEntries(Array.from({ length: VOICE_QUESTIONS }, (_, index) => [
    [`voice_${index}_prompt`, 1600],
    ...VOICE_ASSISTANTS.map(([key]) => [`voice_${index}_${key}`, 1600]),
  ]).flat()),
});

const text = (value) => typeof value === 'string' ? value.trim() : '';
const normalized = (value) => text(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const rowsOf = (value) => text(value).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
const nonEmpty = (...values) => values.every(Boolean);

function inQuarter(value, quarter) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return false;
  return quarter === `${value.slice(0, 4)}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
}

function voiceSummary(input, project, quarter, market, errors) {
  const names = new Set([project?.name, ...text(input.brandAliases).split('|')].map(normalized).filter(Boolean));
  const observedOn = text(input.voiceDate);
  const deviceContext = text(input.voiceDevices);
  const evidence = text(input.voiceEvidence);
  const rows = [];
  const seen = new Set();
  for (let index = 0; index < VOICE_QUESTIONS; index++) {
    const prompt = text(input[`voice_${index}_prompt`]);
    const raw = VOICE_ASSISTANTS.map(([key]) => text(input[`voice_${index}_${key}`]));
    if (!prompt && !raw.some(Boolean)) continue;
    if (!prompt || seen.has(normalized(prompt))) {
      errors.push(`Voice question ${index + 1} needs its own exact prompt.`);
      continue;
    }
    seen.add(normalized(prompt));
    const answers = raw.map((value, assistant) => {
      const namesHeard = value.split('|').map(text).filter(Boolean);
      const status = !value ? 'pending' : value.toLowerCase() === 'unavailable' ? 'unavailable' : value.toLowerCase() === 'none' ? 'none' : 'named';
      return {
        assistant: VOICE_ASSISTANTS[assistant][1], status,
        names: status === 'named' ? namesHeard : [],
        namedProject: status === 'named' && namesHeard.some(name => names.has(normalized(name))),
      };
    });
    rows.push({ position: index + 1, prompt, answers });
  }
  if (rows.some(row => row.answers.some(answer => answer.status !== 'pending')) &&
      (!inQuarter(observedOn, quarter) || !nonEmpty(market, deviceContext, evidence))) {
    errors.push('Voice results need a date in the selected quarter, market, device context and evidence reference.');
    rows.length = 0;
  }
  const summary = VOICE_ASSISTANTS.map(([, assistant], index) => {
    const answers = rows.map(row => row.answers[index]);
    const unavailable = answers.filter(x => x.status === 'unavailable').length;
    const checked = answers.filter(x => x.status === 'named' || x.status === 'none').length;
    return { assistant, checked, namedProject: answers.filter(x => x.namedProject).length, unavailable, pending: VOICE_QUESTIONS - checked };
  });
  return { observedOn, deviceContext, evidence, summary, rows };
}

export function reviewDiscoverySurfaces(input = {}, project = {}) {
  const fields = input ?? {};
  const quarter = text(fields.quarter);
  const market = text(fields.market);
  const errors = [];
  if (!/^\d{4}-Q[1-4]$/u.test(quarter) || !market) errors.push('Enter a calendar quarter and the market you checked.');
  const voice = voiceSummary(fields, project, quarter, market, errors);
  const findings = new Map(DISCOVERY_SURFACES.map(([label]) => [normalized(label), label]));
  const surfaceFindings = [];
  for (const [index, line] of rowsOf(fields.surfaceLog).entries()) {
    const [rawSurface, status, observedOn, observation, source, extra] = line.split('\t').map(text);
    const surface = findings.get(normalized(rawSurface));
    if (!surface || !['confirmed', 'gap', 'unknown'].includes(status) || !inQuarter(observedOn, quarter) || !nonEmpty(market, observation, source) || extra !== undefined) {
      errors.push(`Surface row ${index + 1} needs a listed surface, valid status, quarter date, observation and evidence.`);
      continue;
    }
    surfaceFindings.push({ surface, status, observedOn, observation, source });
  }
  const youtubeRows = [];
  const youtubeContext = text(fields.youtubeContext);
  const seen = new Set();
  for (const [index, line] of rowsOf(fields.youtubeLog).entries()) {
    const [observedOn, query, position, source, extra] = line.split('\t').map(text);
    const rank = /^[1-9]\d{0,3}$/u.test(position ?? '') ? Number(position) : null;
    const key = `${observedOn} ${normalized(query)}`;
    if (!inQuarter(observedOn, quarter) || !nonEmpty(market, youtubeContext, query, source) ||
        (!rank && position !== 'not-seen') || extra !== undefined || seen.has(key)) {
      errors.push(`YouTube row ${index + 1} needs a unique date and query, test context, rank or not-seen, and evidence.`);
      continue;
    }
    seen.add(key);
    youtubeRows.push({ observedOn, query, rank, status: rank ? 'ranked' : 'not-seen', source });
  }
  const report = { quarter, market, project: project?.domain || project?.name || '', voice, surfaceFindings, youtubeContext, youtubeRows };
  return { ...report, errors, copyJson: JSON.stringify(report, null, 2) };
}
