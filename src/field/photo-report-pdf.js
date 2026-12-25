// Render the same ordered photos and public job facts as the shared report page.
import { Flow, newDoc } from './pdf.js';
import { embedPngSafe } from '../util/png-guard.js';
import { reportView, thumbForReport } from './share-pages.js';

export async function photoReportPdf(report) {
  const vm = await reportView(report);
  const ctx = await newDoc({ title: vm.title, at: report.updated_at || report.created_at });
  const flow = new Flow(ctx, vm.label);
  flow.muted(vm.brand);
  flow.h1(vm.title);
  flow.text([vm.label, vm.for_date, vm.job?.type, vm.job?.city].filter(Boolean).join(' · '));
  flow.rule();
  for (const line of vm.body_md.split(/\r?\n/)) {
    const content = line.replace(/\*\*(.+?)\*\*/g, '$1');
    if (/^#{1,3}\s/.test(content)) flow.h2(content.replace(/^#{1,3}\s+/, ''));
    else flow.text(content);
  }

  const images = new Map();
  async function imageFor(id) {
    if (images.has(id)) return images.get(id);
    const thumb = await thumbForReport(report, id);
    let image = null;
    if (thumb) {
      try {
        if (thumb.mime === 'image/jpeg') image = await ctx.doc.embedJpg(thumb.buffer);
        if (thumb.mime === 'image/png') image = await embedPngSafe(ctx.doc, thumb.buffer);
      } catch { /* A missing or damaged preview still has a caption. */ }
    }
    images.set(id, image);
    return image;
  }

  if (vm.pairs.length) {
    flow.h2('Before and after');
    const positions = new Map(vm.photos.map((photo, index) => [photo.id, index + 1]));
    for (const pair of vm.pairs) {
      const cells = [];
      for (const [label, photo] of [['Before', pair.before], ['After', pair.after]]) {
        const image = await imageFor(photo.id);
        cells.push({ label: label + ' - photo ' + positions.get(photo.id), image, size: image?.scaleToFit(240, 145) });
      }
      const height = Math.max(...cells.map(cell => cell.size?.height || 16));
      flow.need(height + 65);
      flow.h2(pair.title || 'Progress comparison');
      flow.need(height + 20);
      for (const [index, cell] of cells.entries()) {
        const x = 54 + index * 254;
        flow.page.drawText(cell.label, { x, y: flow.y - 10, size: 10, font: ctx.bold });
        if (cell.image) flow.page.drawImage(cell.image, { x, y: flow.y - 16 - cell.size.height, ...cell.size });
        else flow.page.drawText('Preview unavailable', { x, y: flow.y - 30, size: 9, font: ctx.font });
      }
      flow.y -= height + 21;
    }
  }
  for (const [index, photo] of vm.photos.entries()) {
    const image = await imageFor(photo.id);
    const size = image?.scaleToFit(500, 240);
    flow.need((size?.height || 16) + 65);
    flow.h2('Photo ' + (index + 1));
    if (image) {
      flow.page.drawImage(image, { x: 54, y: flow.y - size.height, ...size });
      flow.y -= size.height + 5;
    } else flow.muted('Preview unavailable');
    flow.muted([photo.day, photo.stage].filter(Boolean).join(' · '));
    if (photo.caption) flow.text(photo.caption);
  }
  flow.finish();
  return Buffer.from(await ctx.doc.save());
}
