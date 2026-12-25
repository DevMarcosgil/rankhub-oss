export const REPUTATION_FIELDS = Object.freeze({
  repStart: 10, repEnd: 10, repAsOf: 10, reviewLog: 48000, comparable: 4,
  askPlatform: 80, askService: 480, askTown: 480, askEligible: 4, askPolicy: 1600,
  disputeRef: 1600, disputeEvidence: 2400, disputePolicy: 1600, disputeOwner: 480,
  assetQuote: 2400, assetSource: 1600, assetPermission: 1600, assetChannels: 40,
  warrantyName: 480, warrantySource: 1600,
});

const PLATFORM_NAMES = ['Google', 'Yelp', 'Facebook', 'BBB', 'Nextdoor', 'Apple Maps', 'Other'];
const THEMES = [
  ['Speed', /\b(?:fast|quick|prompt|speed|same[- ]day|on time|late|delay(?:ed|s)?)\b/iu],
  ['Price and honesty', /\b(?:price|pricing|honest|fair|transparent|cost|estimate|quote|overcharg\p{L}*)\b/iu],
  ['Cleanup', /\b(?:cleanup|clean up|cleaned|debris|mess|nails)\b/iu],
  ['Communication', /\b(?:communicat\p{L}*|responsive|answered|explained|follow-up|called back)\b/iu],
  ['Workmanship and warranty', /\b(?:workmanship|warranty|guarantee|stood by|craftsmanship)\b/iu],
];
const text = (value) => typeof value === 'string' ? value.trim() : '';
const platformOf = value => PLATFORM_NAMES.find(label => label.toLowerCase() === value?.toLowerCase());

function civilDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function readReviews(input, start, end, asOf, errors) {
  const rows = text(input).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const seen = new Set();
  return rows.flatMap((line, index) => {
    const [id, rawPlatform, business, day, stars, replyDay, review, source, extra] = line.split('\t').map(text);
    const platform = platformOf(rawPlatform);
    const own = business?.toLowerCase() === 'ours';
    const key = JSON.stringify([platform, business?.toLowerCase(), id]);
    if (!platform || !id || !business || !source || !civilDate(day) || day < start || day > end ||
        !/^[1-5]$/u.test(stars) || replyDay === undefined || (replyDay && (!civilDate(replyDay) || replyDay < day || replyDay > asOf)) ||
        extra !== undefined || seen.has(key)) {
      errors.push(`Review row ${index + 1} needs a distinct ID, platform, business, date in range, rating and evidence. Reply dates must fall between the review and check dates.`);
      return [];
    }
    seen.add(key);
    return [{ id, platform, business, own, day, stars: Number(stars), replyDay, review, source }];
  });
}

function summarize(rows) {
  const stars = [0, 0, 0, 0, 0];
  const months = new Map();
  const platforms = new Map();
  const textCount = rows.filter(row => row.review).length;
  for (const row of rows) {
    const month = row.day.slice(0, 7);
    stars[row.stars - 1] += 1;
    months.set(month, (months.get(month) || 0) + 1);
    platforms.set(row.platform, (platforms.get(row.platform) || 0) + 1);
  }
  return {
    count: rows.length, stars, textCount,
    average: rows.length ? Math.round(rows.reduce((sum, row) => sum + row.stars, 0) / rows.length * 100) / 100 : null,
    months: [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, count]) => ({ month, count })),
    platforms: [...platforms].sort(([a], [b]) => a.localeCompare(b)).map(([platform, count]) => ({ platform, count })),
    themes: THEMES.map(([theme, regex]) => ({ theme, count: rows.filter(row => regex.test(row.review)).length })),
  };
}

function requestDraft(input) {
  const platform = platformOf(text(input.askPlatform));
  if (!platform) return null;
  const service = text(input.askService);
  const town = text(input.askTown);
  const context = { platform, service, town };
  if (platform === 'Yelp') return { ...context, status: 'hold', draft: '', reason: 'Monitor Yelp and record public reviews. Yelp asks businesses to avoid soliciting reviews.' };
  if (input.askEligible !== '1' || !service || !town) {
    return { ...context, status: 'hold', draft: '', reason: 'Confirm a completed job, verified service and town, and the same eligibility rule for customers regardless of sentiment.' };
  }
  if (platform !== 'Google' && !text(input.askPolicy)) {
    return { ...context, status: 'hold', draft: '', reason: 'Verify this platform’s review-request rules and record the source before preparing a request.' };
  }
  return {
    ...context, status: 'draft',
    reason: 'Use the job context to identify the recipient and project internally. Leave the rating, wording and decision to review to the customer.',
    draft: `Thank you for choosing us for ${service} in ${town}. If you would like to share your experience, we welcome an honest review.`,
  };
}

function disputePlan(input) {
  const review = text(input.disputeRef);
  const evidence = text(input.disputeEvidence);
  const policy = text(input.disputePolicy);
  const owner = text(input.disputeOwner);
  if (![review, evidence, policy, owner].some(Boolean)) return null;
  if (![review, evidence, policy, owner].every(Boolean)) return {status: 'hold', steps: [], reason: 'Enter a review reference, evidence, policy basis and owner.'};
  return {
    status: 'draft', review, evidence, policy, owner,
    steps: ['Save the original review and date.', 'Verify the specific policy concern against the evidence.', 'Address any genuine service issue and prepare a factual reply.',
      'Use the platform’s reporting process only if the evidence supports it. Record the case reference, decision and any appeal deadline.'],
  };
}

function testimonialPlan(input) {
  const quote = text(input.assetQuote);
  const source = text(input.assetSource);
  const permission = text(input.assetPermission);
  const channels = [...new Set(text(input.assetChannels).split('|').map(text).filter(channel => ['site', 'video', 'social'].includes(channel)))];
  if (![quote, source, permission, ...channels].some(Boolean)) return null;
  if (!quote || !source || !permission || !channels.length) return { status: 'hold', quote: '', channels: [], reason: 'Record the original review, permission for the requested channels and the channels covered.' };
  return { status: 'draft', quote, source, permission, channels, notes: 'Use the approved wording in context. Verify any attribution, image rights and disclosures before publication.' };
}

export function reviewReputation(input = {}, project = {}) {
  const fields = input ?? {};
  const start = text(fields.repStart);
  const end = text(fields.repEnd);
  const asOf = text(fields.repAsOf);
  const errors = [];
  const validPeriod = [start, end, asOf].every(civilDate) && start <= end && end <= asOf;
  if (!validPeriod && (start || end || asOf || text(fields.reviewLog))) errors.push('Enter real dates in order for the sample start, end and response check.');
  const reviews = validPeriod ? readReviews(fields.reviewLog, start, end, asOf, errors) : [];
  const owned = reviews.filter(row => row.own);
  const competitorsByName = new Map();
  for (const row of reviews.filter(row => !row.own)) {
    const key = row.business.toLowerCase();
    if (!competitorsByName.has(key)) competitorsByName.set(key, []);
    competitorsByName.get(key).push(row);
  }
  const complaints = owned.filter(row => row.stars <= 3).map(({ id, platform, day, replyDay, stars, source }) => ({
    id, platform, day, replyDay, stars, source,
    status: replyDay ? (day === replyDay ? 'same-day' : 'late') : (day === asOf ? 'due-today' : 'overdue'),
  }));
  const ask = requestDraft(fields);
  const dispute = disputePlan(fields);
  const testimonial = testimonialPlan(fields);
  const name = text(fields.warrantyName);
  const source = text(fields.warrantySource);
  const warranty = name || source ? { name, source, status: name && source ? 'ready-for-review' : 'needs-evidence' } : null;
  const own = summarize(owned);
  const competitors = [...competitorsByName.values()].map(rows => ({ business: rows[0].business, ...summarize(rows) }));
  const samePlatforms = competitors.every(row => JSON.stringify(row.platforms.map(item => item.platform)) === JSON.stringify(own.platforms.map(item => item.platform)));
  const comparison = fields.comparable === '1' && own.count && competitors.length && samePlatforms ? 'comparable-samples' : 'separate-samples';
  const report = { project: project?.domain || project?.name || '', start, end, asOf, own, complaints, competitors, comparison, ask, dispute, testimonial, warranty };
  return { ...report, errors, copyJson: JSON.stringify(report, null, 2) };
}
