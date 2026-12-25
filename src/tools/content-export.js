// r13-seo (Semrush #75 P2): content publishing. A saved document (My Content / Article Generator / Brief) as HTML
// for a WordPress draft or a Google Docs paste, and as a .docx (Google Docs opens it: File > Open > Upload). Pure:
// no database, no network. The body is the plain text our writers save: "#"-headings, "- " bullets, blank-line
// paragraphs, **bold** and [text](https://...) links; everything else is text, HTML-escaped.
import { zipBuffer } from '../util/zip.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Body text -> blocks: { type: 'h1'|'h2'|'h3'|'p'|'ul', text | items }.
export function docBlocks(body) {
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { out.push({ type: 'p', text: para.join(' ') }); para = []; } };
  const flushList = () => { if (list) { out.push({ type: 'ul', items: list }); list = null; } };
  for (const raw of String(body || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { flushPara(); flushList(); continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flushPara(); flushList(); out.push({ type: `h${Math.min(3, h[1].length)}`, text: h[2].trim() }); continue; }
    const li = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (li) { flushPara(); (list ||= []).push(li[1].trim()); continue; }
    flushList();
    para.push(line);
  }
  flushPara(); flushList();
  return out;
}

// Inline: **bold** and [text](http(s)://...) links; returns [{ text, bold, href }].
export function inlineRuns(text) {
  const runs = [];
  const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let at = 0;
  for (const m of String(text || '').matchAll(re)) {
    if (m.index > at) runs.push({ text: text.slice(at, m.index) });
    if (m[1] != null) runs.push({ text: m[1], bold: true });
    else runs.push({ text: m[2], href: m[3] });
    at = m.index + m[0].length;
  }
  if (at < String(text || '').length) runs.push({ text: String(text).slice(at) });
  return runs;
}

// Google Docs batchUpdate payload: insert the saved Markdown as real paragraphs,
// retaining headings, simple bold/links and bullet lists from the export format.
export function googleDocContent({ title, body }) {
  const heading = String(title || 'Document').trim().slice(0, 300) || 'Document';
  const chunks = [`${heading}\n\n`];
  const requests = [{ updateParagraphStyle: { range: { startIndex: 1, endIndex: heading.length + 2 }, paragraphStyle: { namedStyleType: 'TITLE' }, fields: 'namedStyleType' } }];
  let index = heading.length + 3;
  const append = (value, style = null) => {
    const start = index;
    const runs = inlineRuns(value);
    for (const run of runs) {
      chunks.push(run.text);
      if (run.bold || run.href) requests.push({ updateTextStyle: {
        range: { startIndex: index, endIndex: index + run.text.length },
        textStyle: { ...(run.bold ? { bold: true } : {}), ...(run.href ? { link: { url: run.href } } : {}) },
        fields: [run.bold ? 'bold' : null, run.href ? 'link' : null].filter(Boolean).join(','),
      } });
      index += run.text.length;
    }
    chunks.push('\n'); index++;
    if (style) requests.push({ updateParagraphStyle: { range: { startIndex: start, endIndex: index }, paragraphStyle: { namedStyleType: style }, fields: 'namedStyleType' } });
    return { start, end: index };
  };
  for (const block of docBlocks(body)) {
    if (block.type === 'ul') {
      const start = index;
      for (const item of block.items) append(item);
      requests.push({ createParagraphBullets: { range: { startIndex: start, endIndex: index }, bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE' } });
    } else append(block.text, block.type === 'p' ? null : `HEADING_${block.type.slice(1)}`);
  }
  return { text: chunks.join(''), requests };
}

const htmlInline = (t) => inlineRuns(t).map((r) => (r.bold ? `<strong>${esc(r.text)}</strong>` : r.href ? `<a href="${esc(r.href)}">${esc(r.text)}</a>` : esc(r.text))).join('');

// The post content (no <html> shell): what WordPress receives as the draft body.
export function docToHtml(body) {
  return docBlocks(body).map((b) => (b.type === 'ul' ? `<ul>\n${b.items.map((i) => `<li>${htmlInline(i)}</li>`).join('\n')}\n</ul>` : `<${b.type}>${htmlInline(b.text)}</${b.type}>`)).join('\n');
}

// A standalone HTML file for download (Google Docs: File > Open > Upload keeps headings, lists and links).
export function docToHtmlFile({ title, body, metaDescription }) {
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${esc(title)}</title>\n${metaDescription ? `<meta name="description" content="${esc(metaDescription)}">\n` : ''}</head>\n<body>\n<h1>${esc(title)}</h1>\n${docToHtml(body)}\n</body>\n</html>\n`;
}

const xmlText = (s) => esc(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
function wRuns(text) {
  return inlineRuns(text).map((r) => `<w:r>${r.bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${xmlText(r.href ? `${r.text} (${r.href})` : r.text)}</w:t></w:r>`).join('');
}
const wPara = (text, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${wRuns(text)}</w:p>`;

// Minimal WordprocessingML package: [Content_Types].xml, _rels/.rels, word/document.xml, word/styles.xml.
export function docToDocx({ title, body }) {
  const paras = [wPara(title, 'Title')];
  for (const b of docBlocks(body)) {
    if (b.type === 'ul') for (const i of b.items) paras.push(wPara(`• ${i}`, 'ListParagraph'));
    else paras.push(wPara(b.text, b.type === 'p' ? null : `Heading${b.type.slice(1)}`));
  }
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${W}><w:body>${paras.join('')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const style = (id, name, size, bold) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/></w:rPr></w:style>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${style('Title', 'Title', 48, true)}${style('Heading1', 'heading 1', 36, true)}${style('Heading2', 'heading 2', 30, true)}${style('Heading3', 'heading 3', 26, true)}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style></w:styles>`;
  const types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>';
  return zipBuffer([
    { name: '[Content_Types].xml', data: types },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: document },
    { name: 'word/_rels/document.xml.rels', data: docRels },
    { name: 'word/styles.xml', data: styles },
  ]);
}

// A file name for downloads: ASCII letters, digits and dashes only.
export function exportName(doc, ext) {
  const base = String(doc?.title || 'document').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'document';
  return `${base}-${Number(doc?.id) || 0}.${ext}`;
}
