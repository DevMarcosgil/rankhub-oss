// Post-job preview only. CRM still applies channel policy at request and send time.
import { sanitizeContractorCopy } from './ros-universal-schema.js';

const singleLine = text => sanitizeContractorCopy(String(text || '').split(/[\r\n]/)[0]);
export function buildReviewRequestMessage({
  companyName = '', customerName = '', work = '', reviewUrl = '',
} = {}) {
  const first = singleLine(customerName).split(/\s+/)[0] || 'there';
  const biz = singleLine(companyName) || 'our team';
  const url = String(reviewUrl || '').trim();
  const link = URL.parse(url);
  if (link?.protocol !== 'https:' || link.username || link.password || url.length > 1000 ||
      !/^https:\/\//i.test(url) || /[\s\\]/.test(url)) {
    return {
      ready: false,
      missingLink: true,
      error: 'Add a secure review link in Reputation settings first.',
      sms_text: '',
      email_subject: '',
      email_body: '',
    };
  }

  // Job titles may include internal amounts, links or contact information.
  const title = singleLine(work).replace(/\b(?:a )?roof repair\b/gi, 'a repair');
  const service = !title || title.length > 90 || /[0-9$@]|https?:|www\.|^job$/i.test(title) ? 'your project' : title;
  const text = `Hi ${first}, thank you for choosing ${biz} for ${service}. How did we do? Please share your honest feedback here ${link.href}`;
  return {
    ready: true,
    error: null,
    sms_text: text + ' Reply STOP to opt out.',
    email_subject: `How did ${biz} do?`,
    email_body: text,
  };
}

// Only the stored project and the linked customer can supply a live preview.
// Preparing a draft never creates a message, changes consent or requests delivery.
export async function jobReviewPreview(store, projectId, jobId) {
  const blocked = error => ({ready:false, error, sms_text:'', email_subject:'', email_body:''});
  if (!store?.getReviewContext) return { review:blocked('Job details are unavailable. Try again later.') };
  const context = await store.getReviewContext({ projectId, jobId });
  const { companyName, customerName, smsBlocked, emailBlocked, stage, work } = context;
  const description = String(work || '').split(/[\r\n]/)[0].trim();
  const first = singleLine(customerName).split(/\s+/)[0];
  let review = buildReviewRequestMessage({ ...context, work:description });
  if (!['completed','paid'].includes(stage) && !(stage === 'invoiced' && context.completionRecorded)) {
    review = blocked('Complete the job before requesting feedback.');
  } else if (!companyName || !/^[\p{L}\p{M}’'-]+$/u.test(first) || /^(customer|unknown|test)$/i.test(first)) {
    review = blocked('Check the business and customer names on this job.');
  } else if (!description || description.length > 90 || singleLine(description) !== description ||
      !/^[\p{L}\p{M} ’',&()–-]+$/u.test(description) ||
      /^(job|work|repair|project|service|your project|n\/a|other|test|unknown)$/i.test(description) ||
      /\b(?:internal|margin|markup|confidential|private|cost|profit|password|code|usd|dollars?|dólares|commission|stars?|rated|feedback|review)\b/i.test(description)) {
    review = blocked('Add a short, customer-safe description of the work on the job. Leave out prices and private notes.');
  }
  if (smsBlocked) review.sms_text = '';
  if (emailBlocked) review.email_subject = review.email_body = '';
  return { review, smsBlocked, emailBlocked, customerName, description:review.ready ? description : '',
    reviewUrl:review.ready ? context.reviewUrl : '' };
}
