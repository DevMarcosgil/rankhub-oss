// AISEO-190: draft editorial attribution from operator-reviewed evidence, no client or site writes.
export const PROVENANCE_LIMITS = Object.freeze({
  pageUrl: 1000,
  author: 120,
  authorSource: 320,
  publishedOn: 10,
  revisedOn: 10,
  dateSource: 320,
  changeNote: 320,
  credential: 120,
  credentialSource: 320,
  reviewed: 1,
});

const prohibited = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const plain = (value, max) => {
  if (typeof value !== 'string' || value.length > max || prohibited.test(value)) return '';
  return value.trim().replace(/\s+/g, ' ');
};

function day(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return '';
  const d = new Date(value + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : '';
}

function sameProjectPage(value, domain) {
  if (!/^https?:\/\/[^\s@/?#]+/i.test(value) || /[\s\\?#]/.test(value) || typeof domain !== 'string' ||
      !/^[\p{L}\p{N}.-]+$/u.test(domain.trim())) return '';
  try {
    const normalize = (h) => h.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    const target = normalize(new URL('https://' + domain.trim()).hostname);
    if (!target.includes('.')) return '';
    const page = new URL(value);
    if (page.username || page.password || page.port || normalize(page.hostname) !== target ||
        /%(?![\da-f]{2})/i.test(page.pathname)) return '';
    return page.href;
  } catch {
    return '';
  }
}

export function prepareContentProvenance({ domain, fields = {}, now = new Date().toISOString().slice(0, 10) } = {}) {
  const input = Object.fromEntries(Object.keys(PROVENANCE_LIMITS)
    .map((key) => [key, plain(fields?.[key], PROVENANCE_LIMITS[key])]));
  const page = sameProjectPage(input.pageUrl, domain);
  const published = day(input.publishedOn);
  const revised = day(input.revisedOn);
  const today = day(now);
  const validPublishDate = Boolean(published && today && published <= today);
  const validRevisionDate = Boolean(validPublishDate && revised && revised >= published && revised <= today);
  const credentialEntered = Boolean(input.credential || input.credentialSource);
  const revisionEntered = Boolean(input.revisedOn || input.changeNote);
  const issues = [];
  if (!page) issues.push('Enter this project’s canonical HTTP(S) page URL without a query or fragment.');
  if (!input.author || !input.authorSource) issues.push('Check the real author’s name against an author record and record where you verified it.');
  if (!validPublishDate || !input.dateSource) issues.push('Check the actual publication date against a dated record; do not use a future or guessed date.');
  if (input.reviewed !== '1') issues.push('Confirm you checked the attribution and dates before drafting anything for the page.');
  const baseReady = issues.length === 0;
  if (revisionEntered && (!validRevisionDate || !input.changeNote)) {
    issues.push('Omitted the revision date: enter an actual revision date no earlier than publication and note what substantively changed.');
  }
  if (credentialEntered && (!input.credential || !input.credentialSource)) {
    issues.push('Omitted the credential: enter both the relevant credential and the authoritative source you checked, or leave both blank.');
  }

  const useRevision = revisionEntered && validRevisionDate && Boolean(input.changeNote);
  const useCredential = credentialEntered && Boolean(input.credential && input.credentialSource);
  const draft = baseReady ? [
    'Written by ' + input.author,
    'Published ' + published,
    ...(useRevision ? ['Revised ' + revised] : []),
    ...(useCredential ? ['Relevant credential: ' + input.credential] : []),
  ].join('\n') : '';
  const checklist = baseReady ? [
    'Page: ' + page,
    'Attribution record: ' + input.authorSource,
    'Publication and revision records: ' + input.dateSource,
    ...(useRevision ? ['Substantive change: ' + input.changeNote] : []),
    ...(useCredential ? ['Credential record: ' + input.credentialSource] : []),
    'Show only verified details on the page; make any metadata match what visitors see.',
    'If your media workflow supports content credentials, check the original asset in that workflow; this worksheet cannot verify a signature.',
  ].join('\n') : '';
  return {
    status: issues.length ? 'provenance-gaps' : 'provenance-draft',
    issues, draft, checklist,
    method: 'This is based on records you checked and entered. It does not fetch, verify credentials or C2PA signatures, save or publish anything.',
    nextAction: baseReady
      ? 'Compare the visible page and any author/date metadata in your editor, then copy only the verified attribution.'
      : 'Find the original author and publication records in your CMS or editorial log before adding a byline. Leave unknown information blank.',
  };
}
