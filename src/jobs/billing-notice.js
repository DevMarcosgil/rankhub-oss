// Transactional email only. A failed invoice never authorizes marketing or texting.
// The jobs table is both the outbox (created inside the originating transaction)
// and the delivery fence when a worker restarts after handing off to SMTP.
import { registerJob } from '../jobs.js';
import { txRetry } from '../crm/store.js';
import { config } from '../config.js';
import { isConfigured, sendMail } from '../integrations/mail.js';
import { latestSubscription, verifiedOwner, enabled, addressKey } from '../billing-lifecycle.js';

const notices = {
  failed: ['past_due', 'Payment needs attention', 'Your workspace has moved to the Free plan. Update your card and pay the outstanding invoice to restore paid access.'],
  recovered: ['active', 'Payment confirmed', 'Your workspace has paid access again.'],
  ended: ['canceled', 'Subscription ended', 'Your workspace has moved to the Free plan. You can restart from Billing.'],
};

const done = status => ({ done: true, result: { delivery: status } });

export async function runBillingNotice(job, mailer = sendMail) {
  if (process.env.BILLING_EMAIL_ENABLED !== '1' || (mailer === sendMail && !isConfigured())) return done('disabled');
  const workspaceId = job.workspace_id;
  if (!job.lease_token) return done('lease_lost');
  const delivery = await txRetry(async db => {
    const row = await db.get(`SELECT payload,result FROM jobs WHERE workspace_id=? AND id=? AND type='billing_notice'
      AND state='running' AND run_after<=NOW() AND lease_token=? AND lease_expires_at>NOW() FOR UPDATE`,
      [workspaceId, job.id, job.lease_token]);
    if (!row) return done('lease_lost');
    if (row.result != null) return done('already_reserved');
    // Use the authoritative queue entry, not caller-supplied payload or recipient.
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const { kind, provider, subscriptionId, projectId, eventId } = payload;
    if (kind === 'restart' && (!enabled() || !payload.ownerId)) return done('disabled');
    const owner = await verifiedOwner(db, workspaceId, kind === 'restart' ? payload.ownerId : null, true);
    if (!owner) return done('no_verified_owner');
    let subject, text;
    if (kind === 'trial') {
      const trial = await db.get(`SELECT r.trial_ends_at,p.name FROM field_receptionist_settings r
        JOIN projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id
        WHERE r.workspace_id=? AND r.project_id=? AND r.plan_status='trial' AND r.trial_ends_at>NOW()
          AND r.trial_ends_at<=DATE_ADD(NOW(),INTERVAL 3 DAY) FOR UPDATE`, [workspaceId,projectId]);
      if (!trial || (payload.endsAt && trial.trial_ends_at.toISOString() !== payload.endsAt)) return done('obsolete');
      subject = 'Receptionist trial ending';
      text = 'The trial for ' + trial.name + ' ends on ' + trial.trial_ends_at.toISOString().slice(0, 10) +
        ' UTC. To keep calls covered, check your workspace plan and enable the receptionist in Field. The trial never charges a card.';
    } else {
      const current = await latestSubscription(db, workspaceId, true);
      if (!current || !eventId || current.last_event_id !== eventId || current.subscription_id !== subscriptionId || current.provider !== provider) return done('obsolete');
      if (kind === 'restart') {
        if (owner.plan !== 'free' || current.status !== 'canceled' || addressKey(owner.email) !== payload.addressKey) return done('obsolete');
        subject = 'Your requested billing reminder';
        text = 'You requested a one-time reminder to review your plan. Your subscription remains canceled. You can review available plans in Billing. No payment has been taken for this reminder.';
      } else {
        if (!Object.hasOwn(notices, kind)) return done('unknown');
        const [status, title, body] = notices[kind];
        if (current.status !== status) return done('obsolete');
        subject = title;
        text = body;
      }
    }
    const claim = await db.run(`UPDATE jobs SET result=JSON_OBJECT('delivery','reserved') WHERE id=? AND workspace_id=?
      AND type='billing_notice' AND result IS NULL AND state='running' AND lease_token=? AND lease_expires_at>NOW()`,
      [job.id,workspaceId,job.lease_token]);
    return claim.affectedRows === 1 ? { owner, subject, text } : done('lease_lost');
  });
  if (delivery.done) return delivery;
  const { owner, subject, text } = delivery;
  // No external request while row locks are held. An uncertain handoff must not be sent again.
  try {
    const result = await mailer({ to: owner.email, subject: config.appName + ' · ' + subject,
      text: owner.name + '\n\n' + text + '\n\nOpen Billing while signed in to this workspace.\n' + config.appUrl + '/billing\n',
      messageId: 'billing-' + job.id + '@' + new URL(config.appUrl).hostname,
    });
    return done(result?.sent ? 'sent' : 'unconfirmed');
  } catch { return done('unconfirmed'); }
}

registerJob('billing_notice', job => runBillingNotice(job));
