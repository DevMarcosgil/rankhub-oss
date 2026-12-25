// src/jobs/plan-analyze.js - job 'field/plan-analyze': reads the sheets of one plan analysis with the AI (src/field/plan-ai.js), saving each
// sheet as it goes, until a 40 second budget is spent, then requeues itself. Payload { key: 'plan-analyze:<id>', analysis_id, workspace_id,
// project_id }. One run per analysis at a time (each save checks the version it read, src/field/plan-ai.js; the run that loses requeues 30 s later). A Claude call that fails (timeout, HTTP error,
// refusal, a request the spend ledger holds as uncertain) is NOT retried: the sheet is saved as failed with a plain message, because the ledger refuses an
// identical request and the first one may have been charged (src/budgets.js). A spend limit or a missing key ends the run as failed. Only a non-Claude
// error (database, disk) is left to the job engine (retry after 5 minutes); on its last attempt (fifth failure, src/jobs.js) the analysis is closed as failed.
// The web app and the worker load this file through src/tools/field-plan.js, same as plan-raster.
import { registerJob } from '../jobs.js';
import { advanceAnalysis } from '../field/plan-ai.js';

export function runPlanAnalyze(job, opts = {}) {
  return advanceAnalysis(job, { budgetMs: opts.budgetMs, now: opts.now, deadline: opts.deadline, shutdown: opts.shutdown });
}

registerJob('field/plan-analyze', runPlanAnalyze);
