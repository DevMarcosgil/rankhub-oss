/**
 * M2 Persistent Site Audit Issue State Ledger.
 * Reconciles consecutive crawl runs into persistent lifecycle states:
 *   open | fixed | regressed | muted
 * and emits deterministic task actions (create, auto-close, reopen).
 */

export function issueKey(ruleId, urlKey) {
  return `${String(ruleId).trim()}::${String(urlKey).trim().toLowerCase()}`;
}

/**
 * @param {Array<{rule_id: string, url_key: string, severity?: string, status: string, first_seen_crawl_id: number, last_seen_crawl_id: number, fixed_crawl_id?: number|null, regressed_count?: number, muted_reason?: string|null, task_id?: number|null, first_seen_at?: string}>} priorStates
 * @param {Array<{rule_id: string, url_key: string, severity?: string, detail?: string}>} currentIssues
 * @param {{crawlId: number, crawledAt?: string, autoTaskSeverities?: string[]}} opts
 */
export function reconcileIssueState(priorStates = [], currentIssues = [], opts = {}) {
  const {
    crawlId,
    crawledAt = new Date().toISOString(),
    autoTaskSeverities = ['error'],
  } = opts;

  const priorMap = new Map();
  for (const row of priorStates) {
    priorMap.set(issueKey(row.rule_id, row.url_key), { ...row });
  }

  const currentMap = new Map();
  for (const issue of currentIssues) {
    const key = issueKey(issue.rule_id, issue.url_key);
    if (!currentMap.has(key)) currentMap.set(key, issue);
  }

  const nextStates = [];
  const transitions = { opened: [], stillOpen: [], fixed: [], regressed: [], muted: [] };
  const tasksToCreate = [];
  const tasksToClose = [];
  const tasksToReopen = [];

  // 1. Evaluate issues present in the new crawl
  for (const [key, issue] of currentMap.entries()) {
    const severity = issue.severity || 'warning';
    const prev = priorMap.get(key);

    if (!prev) {
      const state = {
        rule_id: issue.rule_id,
        url_key: issue.url_key,
        severity,
        status: 'open',
        first_seen_crawl_id: crawlId,
        last_seen_crawl_id: crawlId,
        fixed_crawl_id: null,
        regressed_count: 0,
        muted_reason: null,
        task_id: null,
        first_seen_at: crawledAt,
        updated_at: crawledAt,
      };
      nextStates.push(state);
      transitions.opened.push(state);
      if (autoTaskSeverities.includes(severity)) {
        tasksToCreate.push({ rule_id: issue.rule_id, url_key: issue.url_key, severity, reason: 'new_issue' });
      }
      continue;
    }

    if (prev.status === 'muted') {
      const state = { ...prev, last_seen_crawl_id: crawlId, updated_at: crawledAt };
      nextStates.push(state);
      transitions.muted.push(state);
      continue;
    }

    if (prev.status === 'fixed') {
      const state = {
        ...prev,
        severity,
        status: 'regressed',
        last_seen_crawl_id: crawlId,
        fixed_crawl_id: null,
        regressed_count: Number(prev.regressed_count || 0) + 1,
        updated_at: crawledAt,
      };
      nextStates.push(state);
      transitions.regressed.push(state);
      if (prev.task_id) {
        tasksToReopen.push({ task_id: prev.task_id, rule_id: issue.rule_id, url_key: issue.url_key });
      } else if (autoTaskSeverities.includes(severity)) {
        tasksToCreate.push({ rule_id: issue.rule_id, url_key: issue.url_key, severity, reason: 'regressed_issue' });
      }
      continue;
    }

    // Still open (was open or regressed)
    const state = {
      ...prev,
      severity,
      last_seen_crawl_id: crawlId,
      updated_at: crawledAt,
    };
    nextStates.push(state);
    transitions.stillOpen.push(state);
  }

  // 2. Evaluate prior issues that disappeared in the new crawl
  for (const [key, prev] of priorMap.entries()) {
    if (currentMap.has(key)) continue;

    if (prev.status === 'muted') {
      nextStates.push({ ...prev });
      transitions.muted.push(prev);
      continue;
    }

    if (prev.status === 'open' || prev.status === 'regressed') {
      const state = {
        ...prev,
        status: 'fixed',
        fixed_crawl_id: crawlId,
        updated_at: crawledAt,
      };
      nextStates.push(state);
      transitions.fixed.push(state);
      if (prev.task_id) {
        tasksToClose.push({ task_id: prev.task_id, rule_id: prev.rule_id, url_key: prev.url_key, crawlId });
      }
    } else {
      nextStates.push({ ...prev });
    }
  }

  return {
    nextStates,
    transitions,
    counts: {
      opened: transitions.opened.length,
      stillOpen: transitions.stillOpen.length,
      fixed: transitions.fixed.length,
      regressed: transitions.regressed.length,
      muted: transitions.muted.length,
    },
    tasksToCreate,
    tasksToClose,
    tasksToReopen,
  };
}

export function computeIssueAgeDays(firstSeenAt, now = new Date()) {
  const start = new Date(firstSeenAt).getTime();
  const end = new Date(now).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return Math.floor((end - start) / (1000 * 60 * 60 * 24));
}
