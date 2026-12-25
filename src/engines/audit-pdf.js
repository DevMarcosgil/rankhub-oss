// Server-made PDF of a Site Audit (lane S1). @cantoo/pdf-lib, the same library as src/field/pdf.js; Helvetica only, so every
// string passes through clean() first (WinAnsi cannot encode most symbols and would throw). Input is the object from
// auditReport(); nothing here reads the database or the network.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';

const W = 612; const H = 792; const M = 48;
const INK = rgb(0.12, 0.13, 0.15); const MUTED = rgb(0.42, 0.45, 0.5); const LINE = rgb(0.85, 0.86, 0.88);
const TONE = { error: rgb(0.76, 0.16, 0.16), warning: rgb(0.78, 0.5, 0.05), notice: rgb(0.35, 0.4, 0.5), good: rgb(0.1, 0.55, 0.3), warn: rgb(0.78, 0.5, 0.05), bad: rgb(0.76, 0.16, 0.16), muted: rgb(0.42, 0.45, 0.5) };

export function clean(s) {
  return String(s ?? '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/ /g, ' ').replace(/→/g, '->')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e¡-ÿ]/g, '?');
}

export function wrap(font, text, size, maxW) {
  const words = clean(text).split(' ').filter(Boolean);
  const lines = []; let cur = '';
  for (let w of words) {
    // A single token longer than the line (a URL) is cut so it can never overflow the page.
    while (font.widthOfTextAtSize(w, size) > maxW) {
      let n = w.length;
      while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > maxW) n--;
      if (cur) { lines.push(cur); cur = ''; }
      lines.push(w.slice(0, n));
      w = w.slice(n);
    }
    const next = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) <= maxW) cur = next;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}

export async function auditPdf(report, { generatedAt = new Date(), shared = false } = {}) {
  const doc = await PDFDocument.create();
  doc.setProducer('RankHub'); doc.setCreator('RankHub Site Audit');
  doc.setTitle(clean(`Site Audit ${report.project.domain}`));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page = doc.addPage([W, H]); let y = H - M;
  const pages = [page];
  const room = (need) => { if (y - need < M + 24) { page = doc.addPage([W, H]); pages.push(page); y = H - M; } };
  const text = (t, { size = 10, f = font, color = INK, x = M, maxW = W - 2 * M, lead = 1.35, after = 0 } = {}) => {
    for (const line of wrap(f, t, size, maxW)) { room(size * lead); page.drawText(line, { x, y: y - size, size, font: f, color }); y -= size * lead; }
    y -= after;
  };
  const rule = () => { room(8); page.drawLine({ start: { x: M, y: y - 3 }, end: { x: W - M, y: y - 3 }, thickness: 0.6, color: LINE }); y -= 10; };

  text('Site Audit report', { size: 22, f: bold, after: 2 });
  text(report.project.domain, { size: 13, color: MUTED, after: 2 });
  if (!report.crawl) { text('No finished crawl yet.', { size: 11, after: 4 }); return finish(); }
  const c = report.crawl;
  const when = c.finishedAt ? new Date(c.finishedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown time';
  text(`Crawl #${c.id} finished ${when}. ${c.pages} pages fetched (${c.okPages} returned 200), page cap ${c.pageLimit}. Source: RankHub crawler (RankHubBot/1.0). Cost: $0.`, { size: 9, color: MUTED, after: 8 });

  room(60);
  const scoreTone = c.score == null ? 'muted' : c.score >= 90 ? 'good' : c.score >= 70 ? 'warn' : 'bad';
  page.drawText(c.score == null ? '--' : String(c.score), { x: M, y: y - 38, size: 40, font: bold, color: TONE[scoreTone] });
  page.drawText(`Health score: ${report.verdict}`, { x: M + 110, y: y - 20, size: 13, font: bold, color: INK });
  page.drawText(clean(`${report.counts.error || 0} errors   ${report.counts.warning || 0} warnings   ${report.counts.notice || 0} notices`), { x: M + 110, y: y - 38, size: 11, font, color: INK });
  const d = report.diff;
  if (d.previousCrawlId) page.drawText(clean(`Since crawl #${d.previousCrawlId}: ${d.added ?? '?'} new issues, ${d.fixed ?? '?'} fixed`), { x: M + 110, y: y - 54, size: 9, font, color: MUTED });
  y -= 70;
  if (report.history.length > 1) text(`Health over the last crawls: ${report.history.map((h) => h.score).join(', ')}`, { size: 9, color: MUTED, after: 6 });
  rule();

  text('Scores by theme', { size: 13, f: bold, after: 3 });
  for (const t of report.themes) {
    room(14);
    page.drawText(clean(t.label), { x: M, y: y - 10, size: 10, font, color: INK });
    page.drawRectangle({ x: M + 150, y: y - 11, width: 200, height: 8, color: rgb(0.93, 0.94, 0.95) });
    page.drawRectangle({ x: M + 150, y: y - 11, width: Math.max(1, 2 * t.score), height: 8, color: TONE[t.tone] || TONE.muted });
    page.drawText(clean(`${t.score}  (${t.failing} of ${t.rules} checks failing)`), { x: M + 360, y: y - 10, size: 9, font, color: MUTED });
    y -= 15;
  }
  y -= 4; rule();

  for (const sev of ['error', 'warning', 'notice']) {
    const list = report.groups.filter((g) => g.severity === sev);
    text(`${sev === 'error' ? 'Errors' : sev === 'warning' ? 'Warnings' : 'Notices'} (${list.reduce((n, g) => n + g.count, 0)})`, { size: 14, f: bold, color: TONE[sev], after: 3 });
    if (!list.length) { text('None found in this crawl.', { size: 10, color: MUTED, after: 6 }); continue; }
    for (const g of list) {
      room(70);
      text(g.sentence, { size: 10.5, f: bold, after: 1 });
      text(`Why it matters: ${g.why}`, { size: 9, color: MUTED, x: M + 10, maxW: W - 2 * M - 10 });
      text(`How to fix: ${g.fix}`, { size: 9, color: INK, x: M + 10, maxW: W - 2 * M - 10 });
      for (const u of g.urls.slice(0, 3)) text(`- ${u.url}${u.detail ? `  (${u.detail})` : ''}`, { size: 8, color: MUTED, x: M + 10, maxW: W - 2 * M - 10 });
      if (g.count > 3) text(`...and ${g.count - 3} more in RankHub.`, { size: 8, color: MUTED, x: M + 10 });
      y -= 5;
    }
  }
  return finish();

  async function finish() {
    const stamp = clean(`RankHub Site Audit - ${report.project.domain} - generated ${generatedAt.toISOString().slice(0, 10)}${shared ? ' - shared read-only copy' : ''}`);
    pages.forEach((p, i) => {
      p.drawText(stamp, { x: M, y: 26, size: 7.5, font, color: MUTED });
      p.drawText(`Page ${i + 1} of ${pages.length}`, { x: W - M - 50, y: 26, size: 7.5, font, color: MUTED });
    });
    return Buffer.from(await doc.save());
  }
}
