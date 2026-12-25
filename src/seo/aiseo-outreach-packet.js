// Draft media, partner and community materials from operator-reviewed sources.
export const OUTREACH_LIMITS = Object.freeze({
  outreachKind: 24,
  outreachTopic: 180, outreachTarget: 140, outreachTargetUrl: 1000, outreachSourceUrl: 1000,
  outreachObservedOn: 10, outreachEvidence: 1200, outreachDetail: 800, outreachDeadline: 10,
  outreachReviewed: 1, outreachApproved: 1, outreachCitation: 1000, outreachBrokenUrl: 1000, outreachBrokenStatus: 3,
});

export const OUTREACH_PACKETS = Object.freeze([
  { row: 113, key: 'data-license', label: 'Data licensing offer', target: 'Local outlet', destination: 'Outlet’s official newsroom or contact page',
    evidence: 'What the approved dataset contains and who owns it', detail: 'Approved uses, attribution wording and any exclusions',
    approval: 'The rights holder cleared this offer and its attribution terms.' },
  { row: 115, key: 'data-story', label: 'Local data-story pitch', target: 'News outlet', destination: 'Outlet’s local coverage or newsroom page',
    evidence: 'Verified local finding, period and geography', detail: 'Population or sample, measurement method and limitations' },
  { row: 116, key: 'storm-expert', label: 'Storm expert source offer', target: 'Assignment desk', destination: 'Assignment desk or producer’s official contact page',
    evidence: 'What the expert can explain, supported by the source', detail: 'Expert’s name, verified experience and availability' },
  { row: 117, key: 'journalist', label: 'Response to a journalist query', target: 'Reporter or publication', destination: 'Original journalist query or listing',
    evidence: 'Your exact on-record answer to their question', detail: 'Named expert, role and context or limits', deadline: true },
  { row: 118, key: 'scholarship', label: 'Scholarship or community award proposal', target: 'Trade school or program partner', destination: 'School’s program or scholarship office page',
    evidence: 'Approved program goal, audience and eligibility', detail: 'Approved support, application process and requirements',
    approval: 'The program owner approved the funding and eligibility described here.' },
  { row: 119, key: 'supplier', label: 'Supplier case-study pitch', target: 'Supplier or manufacturer', destination: 'Partner’s case studies or media contact page',
    evidence: 'Verified project result and exact supplier role', detail: 'Materials, time period, limits and cleared photos or claims',
    approval: 'Use of the project facts, images and partner name is approved for this pitch.' },
  { row: 120, key: 'partner', label: 'Partner resource suggestion', target: 'Editorial partner', destination: 'Partner’s resource page',
    evidence: 'Why the resource helps the partner’s audience', detail: 'Where it fits and what a reader learns from it',
    approval: 'The resource is cleared for sharing with this partner.' },
  { row: 121, key: 'original-study', label: 'Original research press brief', target: 'Outlet or research editor', destination: 'Publication’s editorial or contributor page',
    evidence: 'Verified aggregate result and its interpretation', detail: 'Population, sample, period, aggregation method and limitations',
    approval: 'The data owner approved the aggregate finding and method for public use.' },
  { row: 122, key: 'credential', label: 'Credential display copy', target: 'Credential holder named by the issuer', destination: 'Page where the credential would appear',
    evidence: 'Exact credential or badge name and current status from the issuer', detail: 'Applicable scope and any published dates or limits' },
  { row: 123, key: 'award', label: 'Local award entry packet', target: 'Award organizer', destination: 'Official award rules and entry page',
    evidence: 'Evidence the entrant fits the category', detail: 'Documented local work or impact to cite in the entry', deadline: true },
  { row: 124, key: 'resource-page', label: 'Citation-backed resource pitch', target: 'Resource page editor', destination: 'Exact resource page reviewed',
    evidence: 'Specific section where the resource would answer a real question', detail: 'How the linked resource fills that gap', citation: true },
  { row: 124, key: 'broken-link', label: 'Broken resource link replacement', target: 'Resource page editor', destination: 'Exact page containing the broken link',
    evidence: 'Link text and the section where the link appears', detail: 'Why the replacement covers the same reader need', citation: true, broken: true },
  { row: 125, key: 'podcast', label: 'Podcast guest pitch', target: 'Host or show', destination: 'Relevant episode or show topic page',
    evidence: 'Relevant episode or audience detail that makes this a fit', detail: 'Prospective guest, relevant experience and practical takeaways' },
  { row: 126, key: 'charity', label: 'Charity build collaboration', target: 'Nonprofit or community partner', destination: 'Partner’s official program page',
    evidence: 'Confirmed community need and approved work to discuss', detail: 'Proposed timing, roles and photo or resident privacy limits',
    approval: 'The project lead and partner cleared this proposal and its public details.' },
  { row: 127, key: 'scam-warning', label: 'Consumer scam-warning checklist', target: 'Local audience or publication', destination: 'Intended public or editorial page',
    evidence: 'Specific consumer warning confirmed by an official agency', detail: 'Specific check residents can perform and the official reporting resource' },
]);

const drafts = {
  'data-license': ({ subject, audience, evidence, detail }) => [
    `Subject: Dataset availability for ${audience}`, '',
    `We have approved data on ${subject} that may be available for your coverage. ${evidence}`,
    `The approved scope for discussion is: ${detail}`,
    'If useful, I can send a description of the fields and confirm the written usage and attribution terms before any transfer.',
  ],
  'data-story': ({ subject, audience, evidence, detail }) => [
    `Subject: Local story idea: ${subject}`, '',
    `For the team at ${audience}, here is a local finding you can verify: ${evidence}`,
    `How to interpret it: ${detail}`,
    'Would this fit your local coverage? I can walk you through the underlying method and help you check what the finding supports.',
  ],
  'storm-expert': ({ subject, audience, evidence, detail }) => [
    `Subject: Local expert source for ${subject}`, '',
    `For ${audience}, we can offer an on-record source for your coverage. ${evidence}`,
    `Expert and interview availability: ${detail}`,
    'If your desk has a deadline, send it along so we can confirm a time.',
  ],
  journalist: ({ subject, audience, evidence, detail }) => [
    `Subject: On-record response to ${subject}`, '',
    `For ${audience}: ${evidence}`, '',
    `Attribution and scope: ${detail}`,
    'Please check with us before using this answer outside the scope of your query.',
  ],
  scholarship: ({ subject, audience, evidence, detail }) => [
    `Subject: Discussing ${subject} with ${audience}`, '',
    `We’d like to discuss a community award or trade-school scholarship. ${evidence}`,
    `Program details cleared for discussion: ${detail}`,
    'Could your program office confirm the eligibility and application steps before we write the announcement?',
  ],
  supplier: ({ subject, audience, evidence, detail }) => [
    `Subject: Case study for ${audience}: ${subject}`, '',
    `We’d like to propose a documented project case study. ${evidence}`,
    `Scope and materials: ${detail}`,
    'Would your editorial team review the facts and images before either team publishes them?',
  ],
  partner: ({ subject, audience, evidence, detail }) => [
    `Subject: Resource suggestion for ${audience}: ${subject}`, '',
    evidence,
    `Suggested placement and reader benefit: ${detail}`,
    'Please consider it if it meets your editorial criteria.',
  ],
  'original-study': ({ subject, audience, evidence, detail }) => [
    `Research brief for ${audience}: ${subject}`, '',
    `Finding: ${evidence}`, '',
    `Method and limitations: ${detail}`, '',
    'Interview offer: a research contact can explain the population covered and where the result should not be generalized.',
  ],
  credential: ({ subject, audience, evidence, detail }) => [
    `${subject}`, `Credential holder: ${audience}`, `Status issued by the named source: ${evidence}`, `Scope: ${detail}`,
  ],
  award: ({ subject, audience, evidence, detail }) => [
    `Draft ${subject} entry for ${audience}`, '',
    `Eligibility: ${evidence}`, '', `Documented local work: ${detail}`,
  ],
  'resource-page': ({ subject, audience, evidence, detail, destination }) => [
    `Subject: Resource for ${subject}`, '',
    `For ${audience}, I reviewed ${destination}. ${evidence}`, `A resource for that section: ${detail}`,
    'Please consider it if it fits your editorial criteria.',
  ],
  'broken-link': ({ subject, audience, evidence, detail, destination, brokenUrl, brokenStatus }) => [
    `Subject: Link update for ${subject}`, '',
    `For ${audience}, I checked ${destination}. ${evidence}`,
    `The link ${brokenUrl} returned HTTP ${brokenStatus} when checked. Here is a replacement for editorial review: ${detail}`,
  ],
  podcast: ({ subject, audience, evidence, detail }) => [
    `Subject: Guest idea for ${audience}: ${subject}`, '',
    evidence, '', `Guest background and possible talking points: ${detail}`,
    'If the topic fits an upcoming episode, I can send a short outline and discuss recording availability.',
  ],
  charity: ({ subject, audience, evidence, detail }) => [
    `Subject: Community build discussion: ${subject}`, '',
    `We’d like to discuss the approved project scope with ${audience}. ${evidence}`,
    `Proposed arrangements: ${detail}`,
    'Can we review who owns each step and get written permission before documenting the build publicly?',
  ],
  'scam-warning': ({ subject, audience, evidence, detail }) => [
    `Consumer checklist for ${audience}: ${subject}`, '',
    `• Review the official warning: ${evidence}`,
    `• Check the details before committing: ${detail}`,
    '• If something looks wrong, keep your records and use the reporting steps from the agency linked below.',
  ],
};

const hiddenControls = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
function plain(value, limit) {
  if (typeof value !== 'string' || value.length > limit || hiddenControls.test(value)) return '';
  return value.trim().replace(/\s+/g, ' ');
}

function publicUrl(value) {
  if (!/^https?:\/\/[^\s@/?#]+/i.test(value) || /[\s\\]/.test(value)) return '';
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port || !/[a-z]\.[a-z]/i.test(url.hostname) ||
      /(?:^|\.)localhost$|\.local\.?$/i.test(url.hostname)) return '';
  return url.href;
}

function day(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return '';
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : '';
}

export function prepareOutreachPacket({ fields = {}, projectName, now = new Date().toISOString().slice(0, 10) } = {}) {
  const f = Object.fromEntries(Object.entries(OUTREACH_LIMITS).map(([key, size]) => [key, plain(fields?.[key], size)]));
  const packet = OUTREACH_PACKETS.find(({ key }) => key === f.outreachKind);
  if (!packet) return { status: 'outreach-gaps', draft: '', issues: ['Choose a packet type.'] };
  const { outreachTopic: subject, outreachTarget: audience, outreachEvidence: evidence, outreachDetail: detail } = f;
  const destination = publicUrl(f.outreachTargetUrl);
  const source = publicUrl(f.outreachSourceUrl);
  const citation = publicUrl(f.outreachCitation);
  const brokenUrl = publicUrl(f.outreachBrokenUrl);
  const brokenStatus = f.outreachBrokenStatus;
  const observed = day(f.outreachObservedOn);
  const deadline = day(f.outreachDeadline);
  const today = day(now);
  const issues = [];
  if (!subject) issues.push('Enter the real topic, credential, category or brief title.');
  if (!audience || !destination) issues.push(`Enter the ${packet.target.toLowerCase()} and a valid destination URL.`);
  if (!evidence || !detail || !source) issues.push('Enter the supported statement, its scope and a valid public evidence URL.');
  if (!observed || !today || observed > today) issues.push('Enter the date you checked the evidence, no later than today.');
  if (packet.approval && f.outreachApproved !== '1') issues.push(`Confirm approval: ${packet.approval}`);
  if (packet.deadline && (!deadline || deadline < today)) issues.push('Enter the verified deadline. Leave an expired query or entry on hold.');
  if (packet.citation && !citation) issues.push('Enter the record of the observed AI citation.');
  if (packet.broken && (!brokenUrl || brokenUrl === source || !['404', '410'].includes(brokenStatus))) {
    issues.push('Confirm the original link and its 404 or 410 response. Use a separate public URL for the replacement.');
  }
  if (f.outreachReviewed !== '1') issues.push('Confirm you reviewed the sources and can share the supplied material.');
  if (issues.length) return { status: 'outreach-gaps', label: packet.label, draft: '', issues };

  const lines = drafts[packet.key]({ subject, audience, evidence, detail, destination, brokenUrl, brokenStatus });
  return {
    status: 'outreach-draft', label: packet.label, issues: [],
    draft: [...lines, '', `Reference: ${source}`].join('\n'),
    checklist: [
      `Project: ${plain(projectName, 180) || 'Current project'}`, `Reviewed ${observed}`, `Destination: ${destination}`,
      ...(packet.deadline ? [`Submission deadline: ${deadline}`] : []),
      ...(packet.citation ? [`Observed citation record: ${citation}`] : []),
      ...(packet.approval ? [packet.approval] : []),
      'Check destinations, wording and permissions before distributing the draft.',
    ].join('\n'),
  };
}
