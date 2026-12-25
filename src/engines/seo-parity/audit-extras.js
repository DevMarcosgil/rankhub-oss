/**
 * Site Audit Crawler Extras (Heading-Level Skip Detector, HTTP 429 Crawl Throttle)
 * + GA4 Measurement Health Evaluator.
 * Patterns inspired by open-seo (Copyright (c) 2026 Ben Senescu, MIT License).
 */

/**
 * Detects skipped heading levels (e.g., H1 -> H3 without H2) from HTML or heading list.
 */
export function detectHeadingLevelSkips(htmlOrLevels) {
  let levels = [];
  if (Array.isArray(htmlOrLevels)) {
    levels = htmlOrLevels.map(Number).filter((n) => n >= 1 && n <= 6);
  } else if (typeof htmlOrLevels === 'string') {
    const re = /<h([1-6])\b/gi;
    let m;
    while ((m = re.exec(htmlOrLevels)) !== null) {
      levels.push(Number(m[1]));
    }
  }

  const skips = [];
  for (let i = 1; i < levels.length; i++) {
    if (levels[i] - levels[i - 1] > 1) {
      skips.push({ from: `h${levels[i - 1]}`, to: `h${levels[i]}`, index: i });
    }
  }
  return { hasSkip: skips.length > 0, levels, skips };
}

/**
 * Polite crawl throttle with HTTP 429 / Retry-After handling,
 * 3-consecutive-refusal circuit breaker, and 2-hour cooldown cap.
 */
export class CrawlThrottle {
  constructor({ maxConsecutiveRefusals = 3, maxCooldownMs = 2 * 60 * 60 * 1000, defaultRetryMs = 5000 } = {}) {
    this.maxConsecutiveRefusals = maxConsecutiveRefusals;
    this.maxCooldownMs = maxCooldownMs;
    this.defaultRetryMs = defaultRetryMs;
    this.consecutiveRefusals = 0;
    this.blockedUntilMs = 0;
  }

  recordResponse(status, retryAfterHeader = null, nowMs = Date.now()) {
    if (status === 429 || status === 503) {
      this.consecutiveRefusals += 1;
      let waitMs = this.defaultRetryMs * Math.pow(2, this.consecutiveRefusals - 1);
      if (retryAfterHeader != null) {
        const secs = Number(retryAfterHeader);
        if (Number.isFinite(secs) && secs >= 0) {
          waitMs = secs * 1000;
        } else {
          const dt = Date.parse(retryAfterHeader);
          if (Number.isFinite(dt) && dt > nowMs) waitMs = dt - nowMs;
        }
      }
      waitMs = Math.min(waitMs, this.maxCooldownMs);
      this.blockedUntilMs = nowMs + waitMs;
      const shouldAbort = this.consecutiveRefusals >= this.maxConsecutiveRefusals;
      return { action: shouldAbort ? 'stop_crawl' : 'pause_and_retry', waitMs, consecutiveRefusals: this.consecutiveRefusals };
    }

    this.consecutiveRefusals = 0;
    this.blockedUntilMs = 0;
    return { action: 'continue', waitMs: 0, consecutiveRefusals: 0 };
  }
}

/**
 * Evaluates GA4 measurement health for local-service / real estate sites:
 * checks whether sessions are flowing and whether lead/call/form key events fire.
 */
export function evaluateGa4MeasurementHealth({
  sessions28d = 0,
  keyEvents = [],
  expectedLeadEvents = ['generate_lead', 'phone_click', 'tel_click', 'form_submit', 'contact_submit'],
}) {
  const findings = [];
  let score = 100;

  if (sessions28d <= 0) {
    findings.push({
      code: 'no_sessions_28d',
      severity: 'error',
      message: 'Zero GA4 sessions recorded in the last 28 days — tag may be missing or misconfigured.',
    });
    score -= 60;
  }

  const activeNames = new Set(
    keyEvents.filter((e) => Number(e.count || 0) > 0).map((e) => String(e.name).toLowerCase())
  );

  if (keyEvents.length === 0) {
    findings.push({
      code: 'no_key_events_configured',
      severity: 'error',
      message: 'No GA4 key events (conversions) are configured for this property.',
    });
    score -= 40;
  } else {
    const matchedLead = expectedLeadEvents.filter((name) => activeNames.has(name.toLowerCase()));
    if (matchedLead.length === 0) {
      findings.push({
        code: 'no_lead_events_firing',
        severity: 'warning',
        message: 'GA4 has sessions/events, but zero call or lead-form key events fired in the last 28 days.',
      });
      score -= 30;
    }
  }

  score = Math.max(0, score);
  const status = score >= 80 ? 'healthy' : score >= 50 ? 'warning' : 'broken';
  return { status, score, findings, source: 'ga4_data_api', cost_usd: 0 };
}
