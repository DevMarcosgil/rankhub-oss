// report_email job: renders a report (same renderer as the share link) and emails it
// through mail.js. Weekly reports re-schedule themselves (+7 days). Without SMTP the
// job records the reason and still re-schedules, so enabling SMTP later just works.
import path from 'node:path';
import ejs from 'ejs';
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import * as mail from '../integrations/mail.js';
import { renderReport, nextRunFor } from '../tools/reports.js';
import { fmt } from '../app.js';
import { fmtLocal } from '../time.js';
import { plainPrices } from '../simple/prices.js';
import { docFromReport, docSlug } from '../engines/view-doc.js';
import { docPdf } from '../engines/doc-pdf.js';

export const deps = { mail: undefined };

export async function scheduleFor(report) {
  const when = nextRunFor(report.schedule);
  if (!when) return null;
  return enqueue('report_email', { key: `report:${report.id}`, reportId: report.id }, { workspaceId: report.workspace_id, runAfter: when, dedupe: true });
}

export async function reportHtml(report, data = null) {
  data = data || await renderReport(report);
  return ejs.renderFile(path.join(config.root, 'views', 'report.ejs'), { ...data, appName: config.appName, appUrl: config.appUrl, fmt, fmtLocal, plainPrices, standalone: true });
}

registerJob('report_email', async (job) => {
  const p = job.payload || {};
  const report = await one('SELECT * FROM reports WHERE id = ?', [p.reportId]);
  if (!report) return { done: true, result: { error: 'report not found' } };
  const next = nextRunFor(report.schedule);
  const finish = (result) => (next ? { done: false, payload: { ...p, last: result }, next } : { done: true, result });
  if (!report.recipient) return finish({ sent: false, reason: 'no recipient on the report' });
  const sender = deps.mail || mail;
  if (!sender.isConfigured()) return finish({ sent: false, reason: 'needs SMTP_HOST, SMTP_USER, SMTP_PASS' });
  // SEO lane S4: the same render becomes the HTML body and a server-made PDF attachment (no headless browser).
  const data = await renderReport(report);
  const html = await reportHtml(report, data);
  const doc = docFromReport(data);
  let attachments = [];
  try { attachments = [{ filename: `${docSlug(doc)}.pdf`, content: await docPdf(doc, { fmt }), contentType: 'application/pdf' }]; }
  catch (e) { console.error(`report_email: PDF failed for report ${report.id}: ${e.message}`); } // the HTML body still goes out
  const r = await sender.sendMail({ to: report.recipient, subject: `${report.name} - ${config.appName} report`, html, text: `Your report "${report.name}" is ${attachments.length ? 'attached as a PDF and shown below' : 'shown below'}.`, attachments });
  if (r.sent) await q('UPDATE reports SET last_sent_at = NOW() WHERE id = ?', [report.id]);
  return finish(r);
});
