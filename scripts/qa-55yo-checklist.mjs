// 55-Year-Old Contractor UX Checklist Scorer (ROS vs. Classic side-by-side)
// Pure zero-dependency harness for scoring browser walkthroughs on the 5 locked criteria:
// 1. Readability (font size, contrast, cramped cards)
// 2. Tap Targets (48px+ touch size, spacing, nothing swipe-hidden)
// 3. Plain Labels (plain words vs. jargon, icons with words, clear first look)
// 4. Taps to Everyday Jobs (find a job, see who owes money, move to Scheduled, send estimate)
// 5. Navigation & Back Behavior (no dead ends, no manual required)

export const CHECKLIST_CRITERIA = [
  { id: 'readability', label: 'Can he read it?', detail: 'Font sizes, contrast in sunlight, uncramped cards' },
  { id: 'tap_targets', label: 'Can he tap it?', detail: '48px+ tap targets, spacing, nothing swipe-hidden' },
  { id: 'plain_labels', label: 'Does it make sense?', detail: 'Plain labels vs jargon, icons with words, clear first look' },
  { id: 'everyday_taps', label: 'Taps to everyday jobs', detail: 'Find a job, see who owes money, move to Scheduled, send estimate' },
  { id: 'back_and_dead_ends', label: 'Back behavior & dead ends', detail: 'Clear way back, zero dead ends, no manual needed' },
];

export const EVERYDAY_JOBS = [
  { id: 'find_job', label: 'Find a job', target_max_taps: 2 },
  { id: 'who_owes_money', label: 'See who owes money', target_max_taps: 2 },
  { id: 'move_to_scheduled', label: 'Move a job to Scheduled', target_max_taps: 3 },
  { id: 'send_estimate', label: 'Send an estimate', target_max_taps: 3 },
];

export function scoreModePass(mode, { scores = {}, tap_counts = {}, blockers = [] } = {}) {
  const evaluated = CHECKLIST_CRITERIA.map((c) => {
    const raw = scores[c.id];
    const valid = Number.isInteger(raw) && raw >= 1 && raw <= 5;
    return {
      id: c.id,
      label: c.label,
      score: valid ? raw : null,
      status: valid ? (raw >= 4 ? 'pass' : raw === 3 ? 'watch' : 'fail') : 'unscored',
    };
  });

  const scored = evaluated.filter((e) => e.score !== null);
  const avgScore = scored.length > 0
    ? Number((scored.reduce((s, e) => s + e.score, 0) / scored.length).toFixed(2))
    : null;

  const jobs = EVERYDAY_JOBS.map((j) => {
    const taps = tap_counts[j.id];
    const valid = Number.isInteger(taps) && taps >= 0;
    return {
      id: j.id,
      label: j.label,
      taps: valid ? taps : null,
      target_max_taps: j.target_max_taps,
      within_target: valid ? taps <= j.target_max_taps : null,
    };
  });

  return {
    mode,
    criteria: evaluated,
    average_score: avgScore,
    scored_count: scored.length,
    total_criteria: CHECKLIST_CRITERIA.length,
    everyday_jobs: jobs,
    blockers: Array.isArray(blockers) ? blockers : [],
    ready_for_field: scored.length === CHECKLIST_CRITERIA.length && evaluated.every((e) => e.score >= 4) && blockers.length === 0,
  };
}

export function compareRosVsClassic(rosInput = {}, classicInput = {}) {
  const ros = scoreModePass('ros', rosInput);
  const classic = scoreModePass('classic', classicInput);
  const winner =
    ros.average_score == null || classic.average_score == null
      ? 'incomplete'
      : ros.average_score > classic.average_score
        ? 'ros'
        : classic.average_score > ros.average_score
          ? 'classic'
          : 'tie';

  return {
    ros,
    classic,
    winner,
    markdown: formatComparisonMarkdown(ros, classic),
  };
}

export function formatComparisonMarkdown(ros, classic) {
  const lines = [
    '| Criterion | ROS | Classic |',
    '| --- | --- | --- |',
  ];
  for (let i = 0; i < CHECKLIST_CRITERIA.length; i += 1) {
    const r = ros.criteria[i];
    const c = classic.criteria[i];
    lines.push(`| ${r.label} | ${r.score ?? '—'}/5 | ${c.score ?? '—'}/5 |`);
  }
  lines.push(`| **Average** | **${ros.average_score ?? '—'}/5** | **${classic.average_score ?? '—'}/5** |`);
  return lines.join('\n');
}
