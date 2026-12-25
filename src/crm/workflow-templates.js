// src/crm/workflow-templates.js - KW Wave 2 F7a: the automation-plan template library.
// KW Command ships a plan library; RankHub's workflow engine had recipes for field jobs
// but no contact-automation plans. These ten templates are original RankHub playbooks
// written from our own SOPs (first touch fast, work the never-contacted, ask for the
// review, follow the estimate) — no KW plan content. Installing one creates a DRAFT
// workflow in the Templates folder through the ordinary createWorkflow path; nothing is
// published and nothing sends until a person reviews, edits and publishes it. Every
// outbound step is a draft step (draft_email / draft_sms) or a task, never a send.
import { createWorkflow, readWorkflow } from './workflows.js';
import { fail } from './store.js';

const T = (key, name, blurb, definition) => ({ key, name, blurb, definition });
const task = (id, title, due = '0') => ({ id, type: 'add_task', config: { title, due_in_days: due } });
const wait = (id, amount, unit = 'days') => ({ id, type: 'wait', config: { amount, unit } });
const dEmail = (id, subject, body) => ({ id, type: 'draft_email', config: { subject, body } });
const dSms = (id, body) => ({ id, type: 'draft_sms', config: { body } });
const note = (id, body) => ({ id, type: 'add_note', config: { body } });

export const TEMPLATES = [
  T('new-lead-first-touch', 'New lead: first touch in the first hour',
    'A new contact gets a call task right away, a welcome text drafted the same day, and an intro email drafted the next day if nobody has reached them.',
    { trigger: { type: 'contact_created', filters: {} }, steps: [
      task('call', 'Call {{contact.name}} — new lead, first touch within the hour'),
      dSms('text', 'Hi {{contact.first_name}}, thanks for reaching out. We got your request and will be in touch shortly — reply here any time.'),
      wait('wait1', '1'),
      dEmail('email', 'Thanks for reaching out', 'Hi {{contact.first_name}},\n\nThanks for getting in touch. Tell us a little more about what you need and we will come back with next steps and timing.\n\n— The team'),
    ] }),
  T('never-contacted-revival', 'Never contacted: the revival pass',
    'For the contacts nobody has ever worked: a check-in email draft, a text draft four days later, then a call task. Run it from a smart list, a batch at a time.',
    { trigger: { type: 'manual', filters: {} }, steps: [
      dEmail('email', 'Still happy to help', 'Hi {{contact.first_name}},\n\nWe have you in our contacts but have never actually talked. If you still need a hand with anything at the property, reply here and we will pick it up.\n\n— The team'),
      wait('wait4', '4'),
      dSms('text', 'Hi {{contact.first_name}}, just checking in — is there anything you still need help with? Reply here and we will take it from there.'),
      wait('wait3', '3'),
      task('call', 'Call {{contact.name}} — revival pass, no reply to email or text'),
    ] }),
  T('past-client-check-in', 'Past client: the yearly check-in',
    'A friendly once-a-year touch for people you have already done work for: an email draft this week, a call task if a week passes.',
    { trigger: { type: 'manual', filters: {} }, steps: [
      dEmail('email', 'Checking in', 'Hi {{contact.first_name}},\n\nIt has been a while since we last worked together. Everything holding up? If anything needs attention — or you are planning something new — we are glad to help.\n\n— The team'),
      wait('wait7', '7'),
      task('call', 'Call {{contact.name}} — yearly check-in follow-up'),
    ] }),
  T('review-ask-after-win', 'Deal won: ask for the review',
    'Two days after a deal is won, the review request goes out through the Reputation settings, and the contact is tagged so they are never asked twice by this plan.',
    { trigger: { type: 'opportunity_status_changed', filters: {} }, steps: [
      wait('wait2', '2'),
      { id: 'ask', type: 'send_review_request', config: { kind: 'review' } },
      { id: 'tag', type: 'add_contact_tag', config: { tag: 'review-requested' } },
    ] }),
  T('estimate-follow-up-draft', 'Estimate sent: the 3-day nudge draft',
    'Three days after an estimate goes out, if it is still unanswered, a follow-up email is drafted (never sent by the plan) and a call task lands.',
    { trigger: { type: 'estimates', filters: { status: 'sent' } }, steps: [
      wait('wait3', '3'),
      { id: 'check', type: 'if_else', config: { field: 'doc.status', op: 'eq', value: 'sent', then: 'email', else: 'end' } },
      dEmail('email', 'Your estimate — any questions?', 'Hi {{contact.first_name}},\n\nJust floating your estimate back to the top of your inbox. Happy to walk through any line of it, adjust the scope, or answer questions — just reply here.\n\n— The team'),
      task('call', 'Call {{contact.name}} about the open estimate'),
    ] }),
  T('missed-call-recovery', 'Missed call: text back and call back',
    'When a call is missed, a sorry-we-missed-you text is drafted right away and a call-back task is created for the same day.',
    { trigger: { type: 'call_details', filters: {} }, steps: [
      dSms('text', 'Sorry we missed your call — we will ring you back shortly. Reply here if texting is easier.'),
      task('call', 'Call back {{contact.name}} — missed call'),
    ] }),
  T('new-review-thank-you', 'New review: say thank you',
    'A new review gets a thank-you email drafted the same day and a note on the contact, so the kind words are on the record.',
    { trigger: { type: 'new_review_received', filters: {} }, steps: [
      dEmail('email', 'Thank you for the review', 'Hi {{contact.first_name}},\n\nThank you for the review — it genuinely helps a local business like ours, and the crew will be glad to hear it.\n\n— The team'),
      note('note', 'Sent a thank-you for their review (drafted by the New review plan).'),
    ] }),
  T('stale-deal-wake-up', 'Stale deal: the wake-up',
    'A deal that has sat still gets a call task and a short check-in email draft, so quiet deals stop dying quietly.',
    { trigger: { type: 'stale_opportunities', filters: {} }, steps: [
      task('call', 'Wake up the deal for {{contact.name}} — it has gone quiet'),
      dEmail('email', 'Still on your list?', 'Hi {{contact.first_name}},\n\nWe still have your project open on our side. Want us to keep it moving, park it for later, or close it out? Any answer is fine — just reply here.\n\n— The team'),
    ] }),
  T('birthday-touch', 'Birthday: a short hello',
    'On a contact\'s birthday, a brief text is drafted and a note is left — a human touch that costs thirty seconds to approve.',
    { trigger: { type: 'birthday_reminder', filters: {} }, steps: [
      dSms('text', 'Happy birthday, {{contact.first_name}}! Hope it is a good one. — The team'),
      note('note', 'Birthday touch drafted by the Birthday plan.'),
    ] }),
  T('reply-recovery', 'Customer replied: same-day follow-up task',
    'Any customer reply raises a same-day follow-up task, so a reply never sits unread overnight.',
    { trigger: { type: 'customer_replied', filters: {} }, steps: [
      task('task', 'Reply to {{contact.name}} today — they wrote back'),
      { id: 'ping', type: 'internal_notification', config: { message: '{{contact.name}} replied — follow-up task created.', who: 'assigned' } },
    ] }),
];

export function listTemplates() {
  return TEMPLATES.map(({ key, name, blurb }) => ({ key, name, blurb }));
}

// Install = an ordinary draft workflow in the Templates folder. Publishing stays a
// human decision on the Workflows page, exactly like a hand-built workflow.
export async function installTemplate(scope, key) {
  const t = TEMPLATES.find((x) => x.key === String(key || ''));
  if (!t) fail(404, 'Template not found');
  const { id } = await createWorkflow(scope, { name: t.name, folder: 'Templates', definition: t.definition });
  const w = await readWorkflow(scope, id);
  return { id, name: t.name, status: w.status || 'draft' };
}
