import { fillHtml } from './w53-rules.js';

const PAGE_BYTES = 32 * 1024;
const FULL_BYTES = 512 * 1024;

export function agentDocumentsEnabled(site, settings) {
  if (site?.status !== 'published' || !['website', 'blog'].includes(site.kind) || !settings) return false;
  return settings.agent_documents === true && !settings.seo?.noindex;
}

const escapeText = (value) => String(value ?? '')
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/[\\`*_\[\]#!|]/g, '\\$&')
  .replace(/^[ \t]+|[ \t]+$/gm, '')
  .replace(/^(\d+)\.(?=\s)/gm, '$1\\.')
  .replace(/^-(?=\s)/gm, '\\-');
const oneLine = (value) => escapeText(String(value ?? '').replace(/\s+/g, ' ').trim());
const titleOf = (entry) => oneLine(entry.page.published_title || entry.content.seo?.title) || 'Public page';
const descriptionOf = (entry) => oneLine(entry.content.seo?.description);
const sharedTitle = (entries) => entries[0]?.path === '/' ? titleOf(entries[0]) : 'Published pages';
const width = (text) => Buffer.byteLength(text, 'utf8');
const plain = (text) => fillHtml(text, {});
const visible = (item) => item && !item.hide_mobile && !item.hide_desktop;
const htmlUrl = (origin, base, entry) => origin + base + entry.path;
export const markdownPath = (entry) => entry.path === '/' ? '/index.md' : `${entry.path}/index.md`;

function* publicText(sections) {
  for (const section of Array.isArray(sections) ? sections : []) {
    if (!visible(section)) continue;
    for (const column of section.columns || []) for (const element of column.elements || []) {
      if (!visible(element)) continue;
      if (element.type === 'row') {
        yield* publicText([element]);
      } else if (element.type === 'heading' && element.text) {
        const level = Math.min(6, Math.max(2, Number(element.level) + 1 || 2));
        yield `${'#'.repeat(level)} ${oneLine(plain(element.text))}`;
      } else if (element.type === 'text' && element.text) {
        yield escapeText(plain(element.text)).trim();
      } else if (element.type === 'image' && element.alt) {
        yield `Image description: ${oneLine(element.alt)}`;
      }
    }
  }
}

export function agentIndex(origin, base, entries) {
  const links = entries.map((entry) => {
    const description = descriptionOf(entry);
    return `- [${titleOf(entry)}](${origin}${base}${markdownPath(entry)})${description ? `: ${description}` : ''}`;
  });
  return [`# ${sharedTitle(entries)}`, '> Markdown copies of key published pages for browsing tools.',
    ['## Pages', ...links].join('\n'), `## Optional\n- [Combined page text](${origin}${base}/llms-full.txt)`].join('\n\n') + '\n';
}

export function agentPage(origin, base, entry, level = 1) {
  const title = `${'#'.repeat(level)} ${titleOf(entry)}`;
  const source = `[View the published page](${htmlUrl(origin, base, entry)})`;
  const description = descriptionOf(entry);
  const blocks = [title, source, ...(description ? [`> ${description}`] : [])];
  let bytes = width(blocks.join('\n\n'));
  for (const text of publicText(entry.content.sections)) {
    if (!text) continue;
    bytes += width(text) + 2;
    if (bytes > PAGE_BYTES) {
      blocks.push('See the published page for the remaining content.');
      break;
    }
    blocks.push(text);
  }
  return blocks.join('\n\n') + '\n';
}

export function agentFull(origin, base, entries) {
  const blocks = [`# ${sharedTitle(entries)}`, 'Published page text'];
  let bytes = width(blocks.join('\n\n'));
  for (const entry of entries) {
    const text = agentPage(origin, base, entry, 2).trimEnd();
    bytes += width(text) + 2;
    if (bytes > FULL_BYTES) {
      blocks.push(`[Browse all page copies](${origin}${base}/llms.txt)`);
      break;
    }
    blocks.push(text);
  }
  return blocks.join('\n\n') + '\n';
}
