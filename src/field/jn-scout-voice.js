// src/field/jn-scout-voice.js — JobNimbus parity JN-170 (Scout AI) & Fall 2026 Analytics AI:
// 1. Safe, deterministic parser for field voice commands ("move job 1042 to Scheduled",
//    "add note to job 1042 ...", "create task for job 1042 ..."). Always returns a
//    structured confirmation payload; never mutates the DB without explicit user tap.
// 2. Read-only Analytics AI natural-language router mapping contractor questions to
//    RankHub's built-in report presets (Sales, Workflow, Accounts Receivable, Profit Tracker).

export const ANALYTICS_DASHBOARDS = Object.freeze({
  sales: { key: 'sales', label: 'Sales & Close Rate', route: '/field/reports?preset=sold_jobs' },
  workflow: { key: 'workflow', label: 'Workflow & Days in Status', route: '/field/reports?preset=days_in_status' },
  ar: { key: 'ar', label: 'Accounts Receivable Aging', route: '/field/reports?preset=ar_aging' },
  profit: { key: 'profit', label: 'Profit Tracker & Margins', route: '/field/profit' },
  lead_sources: { key: 'lead_sources', label: 'Lead-Source Revenue', route: '/field/reports?preset=lead_source_revenue' },
});

/**
 * Parses a spoken field command into a safe confirmation action preview.
 */
export function parseFieldVoiceCommand(rawTranscript) {
  const text = String(rawTranscript || '').trim();
  if (!text) return { recognized: false, action: 'unknown', reason: 'Empty transcript' };

  // Pattern 1: "move job 1042 to Scheduled" / "set job #1042 status to In Progress"
  const moveMatch = text.match(/^(?:move|set|update)\s+job\s+#?(\d+)\s+(?:status\s+)?to\s+(.+)$/i);
  if (moveMatch) {
    return {
      recognized: true,
      action: 'move_job_status',
      requires_confirmation: true,
      job_id: Number(moveMatch[1]),
      target_status: moveMatch[2].trim().replace(/[.!?]+$/, ''),
      summary: `Move job #${moveMatch[1]} to "${moveMatch[2].trim().replace(/[.!?]+$/, '')}"`,
    };
  }

  // Pattern 2: "add note to job 1042: ..." / "note on job #1042 ..."
  const noteMatch = text.match(/^(?:add\s+note|log\s+note|note)\s+(?:to|on|for)\s+job\s+#?(\d+)[:\s-]+(.+)$/i);
  if (noteMatch) {
    return {
      recognized: true,
      action: 'add_job_note',
      requires_confirmation: true,
      job_id: Number(noteMatch[1]),
      body: noteMatch[2].trim(),
      summary: `Add note on job #${noteMatch[1]}`,
    };
  }

  // Pattern 3: "create task for job 1042: ..." / "add task on job #1042 ..."
  const taskMatch = text.match(/^(?:create|add)\s+task\s+(?:for|on|to)\s+job\s+#?(\d+)[:\s-]+(.+)$/i);
  if (taskMatch) {
    return {
      recognized: true,
      action: 'create_job_task',
      requires_confirmation: true,
      job_id: Number(taskMatch[1]),
      title: taskMatch[2].trim().slice(0, 160),
      summary: `Create task on job #${taskMatch[1]}: "${taskMatch[2].trim().slice(0, 80)}"`,
    };
  }

  return {
    recognized: false,
    action: 'unknown',
    transcript: text,
    reason: 'Try: "Move job 1042 to Scheduled", "Add note to job 1042: ...", or "Create task for job 1042: ..."',
  };
}

/**
 * Maps a plain-English analytics question to a safe, read-only RankHub report dashboard.
 */
export function routeAnalyticsQuestion(rawQuestion) {
  const q = String(rawQuestion || '').trim().toLowerCase();
  if (!q) return { matched: false, dashboard: null };

  if (/(receivable|unpaid|overdue|owed|aging|invoice)/.test(q)) {
    return { matched: true, dashboard: ANALYTICS_DASHBOARDS.ar };
  }
  if (/(profit|margin|cost|budget|gross)/.test(q)) {
    return { matched: true, dashboard: ANALYTICS_DASHBOARDS.profit };
  }
  if (/(stuck|bottleneck|days in|stage|workflow|pipeline|slow)/.test(q)) {
    return { matched: true, dashboard: ANALYTICS_DASHBOARDS.workflow };
  }
  if (/(source|marketing|campaign|google|referral|roi)/.test(q)) {
    return { matched: true, dashboard: ANALYTICS_DASHBOARDS.lead_sources };
  }
  if (/(sales|sold|revenue|close rate|rep|won)/.test(q)) {
    return { matched: true, dashboard: ANALYTICS_DASHBOARDS.sales };
  }
  return { matched: false, dashboard: ANALYTICS_DASHBOARDS.sales };
}
