export const OWNED_EVIDENCE_FIELDS = Object.freeze({
  ownedDate: 10, ownedPageLog: 20000, intakeService: 1000, intakeArea: 2000, intakeHours: 1000,
  intakeSource: 1200, intakeHandoff: 1200, intakeApproved: 4,
});

const text = value => typeof value === 'string' ? value.trim() : '';
const publicOrigin = domain => {
  try {
    const u = new URL(`https://${text(domain)}`);
    return !u.username && !u.password && !u.port && u.pathname === '/' && !u.search && !u.hash && u.hostname.includes('.') ? u.origin : '';
  } catch { return ''; }
};

function checkedUrl(value, origin) {
  const valueText = text(value);
  if (!valueText || !origin || valueText.startsWith('//') || valueText.includes('\\')) return null;
  try {
    const u = new URL(valueText, origin);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.search && !u.hash ? u : null;
  } catch { return null; }
}

const hostOf = domain => domain.replace(/^www\./u, '');
const ownUrl = (u, origin) => u && hostOf(u.hostname) === hostOf(new URL(origin).hostname);
const publicSitePage = (u, origin) => ownUrl(u, origin) && !/^\/(?:api|auth|admin|login|account|share)(?:\/|$)/iu.test(u.pathname);

function validPublicBooking(u, origin) {
  if (!u) return false;
  if (hostOf(u.hostname) === 'ops.example.com') return /^\/book\/[a-z0-9-]+\/[a-z0-9-]+\/?$/iu.test(u.pathname);
  return publicSitePage(u, origin);
}

function validYoutube(u) {
  return u && hostOf(u.hostname) === 'youtube.com' && /^\/(?:@[a-z0-9_.-]+|channel\/[a-z0-9_-]+)\/?$/iu.test(u.pathname);
}

function checkedDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000')) return false;
  const time = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === value;
}

function readPages(log, origin, errors) {
  const seen = new Set();
  return text(log).split(/\r?\n/u).filter(line => line.trim()).flatMap((line, index) => {
    const [path, reproducible, firstParty, source, permission, channel, offer, optIn, extra] = line.split('\t').map(text);
    const page = checkedUrl(path, origin);
    if (!publicSitePage(page, origin) || !['yes', 'no', 'unknown'].includes(reproducible) || !['approved', 'pending'].includes(permission) ||
        !['email', 'sms', 'youtube', 'none'].includes(channel) || !['confirmed', 'pending'].includes(optIn) ||
        extra !== undefined || seen.has(page.pathname)) {
      errors.push(`Page row ${index + 1} needs one unique project page and values from the listed options.`);
      return [];
    }
    seen.add(page.pathname);
    const link = checkedUrl(offer, origin);
    const validOffer = channel === 'youtube' ? validYoutube(link) : publicSitePage(link, origin);
    let moat = 'review-reproducibility';
    if (reproducible === 'yes') moat = 'replace-public-summary';
    if (reproducible === 'no') moat = firstParty && source && permission === 'approved' ? 'first-party-evidenced' : 'verify-first-party-proof';
    let audience = 'missing-offer';
    if (channel !== 'none') audience = validOffer && optIn === 'confirmed' ? 'opt-in-evidenced' : 'check-offer-and-opt-in';
    return [{ page: page.href, reproducible, firstParty, source, permission, moat, channel, offer: validOffer ? link.href : '', audience }];
  });
}

function draftIntake(input, project, origin, reviewedOn, errors) {
  const { intakeService, intakeArea, intakeHours, intakeSource, intakeHandoff, intakeApproved } = input;
  if (![intakeService, intakeArea, intakeHours, intakeSource, intakeHandoff, intakeApproved].some(value => text(value))) return null;
  const service = text(intakeService);
  const serviceArea = text(intakeArea);
  const operatingHours = text(intakeHours);
  const source = checkedUrl(intakeSource, origin);
  const handoff = checkedUrl(intakeHandoff, origin);
  if (!text(project.name) || !service || !serviceArea || !publicSitePage(source, origin) || !validPublicBooking(handoff, origin) || intakeApproved !== '1') {
    errors.push('Intake facts need an approved service and area, a public source on this project and a verified visitor booking page.');
    return null;
  }
  return {
    schemaVersion: 1, reviewedOn, business: text(project.name), website: origin, service, serviceArea,
    ...(operatingHours ? { operatingHours } : {}), publicSource: source.href,
    intake: {
      mode: 'human-handoff', url: handoff.href, appointmentConfirmed: false,
      instructions: 'Direct the visitor to the booking page to review terms and submit their own details. Dates, availability, prices and appointments require confirmation there.',
    },
  };
}

export function reviewOwnedEvidence(input = {}, project = {}) {
  const fields = input ?? {};
  const origin = publicOrigin(project?.domain);
  const reviewedOn = text(fields.ownedDate);
  const errors = [];
  if (!origin || !checkedDate(reviewedOn)) return { errors: ['Select a project with a public domain and enter a real review date.'], pages: [], intakeJson: '', reportJson: '' };
  const pages = readPages(fields.ownedPageLog, origin, errors);
  const intake = draftIntake(fields, project, origin, reviewedOn, errors);
  return {
    errors, pages,
    reportJson: pages.length ? JSON.stringify({ reviewedOn, website: origin, pages }, null, 2) : '',
    intakeJson: intake ? JSON.stringify(intake, null, 2) : '',
  };
}
