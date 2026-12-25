// AISEO-187: a draft contingency for an operator's observed citation, not an engine check.
const MAX_ROWS = 100;
const MAX_URL = 2048;
const URL_ERROR = 'Enter an absolute HTTP(S) page URL on this project domain.';
const controls = /[\u0000-\u001F\u007F]/;

function text(value, cap) {
  if (typeof value !== 'string' || value.length > cap * 2) return null;
  const clean = value.trim().replace(/\s+/g, ' ');
  return clean && clean.length <= cap && !controls.test(clean) ? clean : null;
}

function aliasKey(host) {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

export function projectHost(value) {
  if (typeof value !== 'string' || value.length > 255 || !/^[\p{L}\p{N}.-]+$/u.test(value.trim())) return null;
  try {
    const host = aliasKey(new URL(`https://${value.trim()}`).hostname);
    const labels = host.split('.');
    if (labels.length < 2 || !/[a-z]/.test(labels.at(-1)) ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return host;
  } catch {
    return null;
  }
}

export function target(value, host) {
  if (typeof value !== 'string' || value.length > MAX_URL || controls.test(value) ||
      /[\\]/.test(value) || !/^https?:\/\/[^\s/?#@]+(?=[/?#]|$)/i.test(value.trim())) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.port || aliasKey(url.hostname) !== host) return null;
    if (/%(?![0-9a-f]{2})/i.test(url.pathname)) return null;
    // RFC unreserved percent forms refer to the same path. Preserve case and reserved
    // delimiters; do not infer arbitrary case, canonical, subdomain or redirect aliases.
    const path = url.pathname.replace(/%[0-9a-f]{2}/gi, escape => {
      const char = String.fromCharCode(Number.parseInt(escape.slice(1), 16));
      return /[A-Za-z0-9._~-]/.test(char) ? char : escape.toUpperCase();
    }).replace(/\/+$/, '') || '/';
    // Do not accept obvious default-document aliases as a second asset.
    const identity = path.replace(/\/index\.html?$/i, '') || '/';
    return {identity, url: `${url.protocol}//${url.hostname.replace(/\.$/, '')}${path}`};
  } catch {
    return null;
  }
}

export function civilDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : null;
}

function asOfDay(now) {
  if (now === undefined) return new Date().toISOString().slice(0, 10);
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? civilDay(now.toISOString().slice(0, 10)) : null;
  return civilDay(now);
}

function missing(value) {
  return value == null || (typeof value === 'string' && !value.trim());
}

/**
 * now optionally accepts a UTC YYYY-MM-DD or Date for reproducible review.
 * Given URLs/evidence are not fetched. Candidate means reviewable, not verified.
 */
export function planCitationBackups(input) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const host = projectHost(data.domain);
  const today = asOfDay(data.now);
  const issues = [];
  let hardError = false;
  function issue(field, message, hard = false) {
    issues.push({field, message});
    hardError ||= hard;
  }
  if (!host) issue('domain', 'Enter the project hostname without a scheme, port, or path.', true);
  if (!today) issue('now', 'Use a valid review date (YYYY-MM-DD or a Date).', true);
  if (!Array.isArray(data.rows) || data.rows.length > MAX_ROWS) issue('rows', `Enter up to ${MAX_ROWS} citation observations.`, true);
  if (hardError) return {status: 'invalid', entries: [], issues};
  if (!data.rows.length) {
    issue('rows', 'Add a dated observed citation with its engine, prompt and exact page URL.');
    return {status: 'needs-review', entries: [], issues};
  }

  const grouped = new Map();
  const dated = new Map();
  const incomplete = [];
  for (const [index, row] of data.rows.entries()) {
    const prefix = `rows[${index}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      issue(prefix, 'Enter an observation and its proposed backup as one row.', true);
      continue;
    }
    const engine = text(row.engine, 60);
    const prompt = text(row.prompt, 500);
    const day = civilDay(row.observedOn);
    const observedOn = day && day <= today ? day : null;
    const primary = missing(row.primaryUrl) ? null : target(row.primaryUrl, host);
    const backup = missing(row.backupUrl) ? null : target(row.backupUrl, host);
    const matchEvidence = text(row.matchEvidence, 800);
    const nextAction = text(row.nextAction, 500);
    if (row.primaryUrl != null && !missing(row.primaryUrl) && !primary) issue(`${prefix}.primaryUrl`, URL_ERROR, true);
    if (row.backupUrl != null && !missing(row.backupUrl) && !backup) issue(`${prefix}.backupUrl`, URL_ERROR, true);
    const entry = {engine, prompt, observedOn, primaryUrl: primary?.url ?? null, backupUrl: backup?.url ?? null,
      status: 'needs-observation', action: '', matchEvidence};
    if (!engine || !prompt || !observedOn || !primary) {
      if (!engine) issue(`${prefix}.engine`, 'Name the engine where the citation was observed (up to 60 characters).');
      if (!prompt) issue(`${prefix}.prompt`, 'Enter the prompt used when the citation was observed (up to 500 characters).');
      if (!observedOn) issue(`${prefix}.observedOn`, 'Enter a valid observation date (YYYY-MM-DD) that is not in the future.');
      if (!primary && missing(row.primaryUrl)) issue(`${prefix}.primaryUrl`, 'Enter the exact cited page URL from the observation.');
      entry.action = 'Add the engine, prompt, exact cited URL and date before choosing a backup.';
      incomplete.push({index, entry});
      continue;
    }
    const key = JSON.stringify([engine.toLowerCase(), prompt.toLowerCase(), primary.identity]);
    const record = {index, prefix, entry, backup, primary, nextAction};
    const datedKey = JSON.stringify([key, observedOn]);
    const sameDay = dated.get(datedKey);
    if (sameDay && (sameDay.backup?.identity !== backup?.identity ||
        sameDay.entry.matchEvidence !== matchEvidence || sameDay.nextAction !== nextAction)) {
      issue(prefix, 'This citation has conflicting backup details for the same observation date; keep one reviewed draft.', true);
    } else if (!sameDay) {
      dated.set(datedKey, record);
    }
    const prev = grouped.get(key);
    if (!prev || prev.entry.observedOn < observedOn) grouped.set(key, record);
  }
  if (hardError) return {status: 'invalid', entries: [], issues};

  const planned = [...grouped.values()];
  for (const {prefix, entry, backup, primary, nextAction} of planned) {
    if (!backup || backup.identity === primary.identity) {
      entry.status = 'needs-backup';
      entry.action = 'Identify a different project page that independently answers the same prompt and document why.';
      issue(`${prefix}.backupUrl`, !backup ? 'Add one independent backup page.' : 'A different host alias, query string, fragment, or default-document alias is not an independent backup page.');
    } else if (!entry.matchEvidence || !nextAction) {
      entry.status = 'needs-evidence';
      entry.action = 'Document how the backup answers the same prompt and record the next manual review step.';
      if (!entry.matchEvidence) issue(`${prefix}.matchEvidence`, 'Describe the matching topic, intent or evidence (up to 800 characters).');
      if (!nextAction) issue(`${prefix}.nextAction`, 'Enter the next manual review step (up to 500 characters).');
    } else {
      entry.status = 'candidate';
      entry.action = nextAction;
    }
  }
  const entries = incomplete.concat(planned).sort((a, b) => a.index - b.index).map(row => row.entry);
  return {status: entries.every(entry => entry.status === 'candidate') ? 'draft' : 'needs-review', entries, issues};
}
