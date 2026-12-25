// Trash auto-delete sweep: jobs-org's purgeExpiredTrash, throttled to one pass an hour through the
// security rate-limit table (the same bounded-cleanup pattern as the DNI visit purge), run from the
// scheduler in src/worker.js. Each pass permanently deletes the jobs whose own 30 days in the trash
// are up, through purgeJob — the owner's hard-delete path, guards included.
import { consumeRateLimit } from '../security.js';
import { purgeExpiredTrash } from './jobs-org.js';
import { purgeExpiredProposalTrash } from './proposal-lists.js';

export async function purgeExpiredTrashHourly({ log = () => {} } = {}) {
  if (!await consumeRateLimit('field-trash-auto-delete', { limit: 1, seconds: 3600 })) return { throttled: true, purged: 0 };
  const out = await purgeExpiredTrash({ log });
  if (out.due) log('info', `trash auto-delete: ${out.purged} purged, ${out.skipped} kept of ${out.due} due`);
  return out;
}

// Proposal Trash (915): the same rolling-30-days rule for proposals, its own throttle key, run right
// after the job sweep in src/worker.js. Each pass permanently deletes the proposals whose own 30 days
// in the trash are up, through purgeProposal — the owner's hard-delete path, guards included.
export async function purgeExpiredProposalTrashHourly({ log = () => {} } = {}) {
  if (!await consumeRateLimit('field-proposal-trash-auto-delete', { limit: 1, seconds: 3600 })) return { throttled: true, purged: 0 };
  const out = await purgeExpiredProposalTrash({ log });
  if (out.due) log('info', `proposal trash auto-delete: ${out.purged} purged, ${out.skipped} kept of ${out.due} due`);
  return out;
}
