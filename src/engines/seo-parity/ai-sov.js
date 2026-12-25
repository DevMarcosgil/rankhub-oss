/**
 * Cross-Brand AI Share of Voice & Unicode-Safe Brand Mention Matcher.
 * Strips URLs and email addresses before matching to prevent false positives.
 * Pattern inspired by open-seo (Copyright (c) 2026 Ben Senescu, MIT License).
 */

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripUrlsAndEmails(text = '') {
  return String(text)
    .replace(/https?:\/\/[^\s)]+/gi, ' ')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, ' ');
}

export function countBrandMentions(text = '', aliases = []) {
  const cleaned = stripUrlsAndEmails(text);
  let count = 0;
  for (const alias of aliases) {
    if (!alias || !alias.trim()) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(alias.trim())}(?![\\p{L}\\p{N}])`, 'giu');
    const matches = cleaned.match(re);
    if (matches) count += matches.length;
  }
  return count;
}

/**
 * Computes a cross-brand Share of Voice leaderboard across AI responses.
 *
 * @param {Array<{prompt: string, responseText: string, citedDomains?: string[]}>} responses
 * @param {Array<{brand: string, domain: string, aliases?: string[]}>} brands
 */
export function computeCrossBrandShareOfVoice(responses = [], brands = []) {
  const totals = brands.map((b) => ({
    brand: b.brand,
    domain: b.domain.toLowerCase().replace(/^www\./, ''),
    aliases: [b.brand, ...(b.aliases || [])],
    promptsMentioned: 0,
    totalMentions: 0,
    citedCount: 0,
  }));

  for (const resp of responses) {
    const citedSet = new Set(
      (resp.citedDomains || []).map((d) => String(d).toLowerCase().replace(/^www\./, ''))
    );

    for (const entry of totals) {
      const m = countBrandMentions(resp.responseText, entry.aliases);
      if (m > 0) {
        entry.promptsMentioned += 1;
        entry.totalMentions += m;
      }
      if (citedSet.has(entry.domain)) {
        entry.citedCount += 1;
      }
    }
  }

  const grandMentions = totals.reduce((acc, t) => acc + t.totalMentions, 0);
  const promptCount = responses.length;

  return {
    promptCount,
    leaderboard: totals
      .map((t) => ({
        brand: t.brand,
        domain: t.domain,
        promptsMentioned: t.promptsMentioned,
        promptCoveragePct: promptCount ? Number(((t.promptsMentioned / promptCount) * 100).toFixed(2)) : 0,
        totalMentions: t.totalMentions,
        shareOfVoicePct: grandMentions ? Number(((t.totalMentions / grandMentions) * 100).toFixed(2)) : 0,
        citedCount: t.citedCount,
      }))
      .sort((a, b) => b.shareOfVoicePct - a.shareOfVoicePct || b.citedCount - a.citedCount),
  };
}
