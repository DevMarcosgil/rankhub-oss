// Funnel and website AI (GHL parity wave 2, lane 11, GHL-657): draft pages from a short brief. Behind the existing Claude helper
// (src/integrations/claude.js) and its budget; with no ANTHROPIC key it says so and does nothing. The model may only use plain
// elements (headings, text, buttons, dividers, spacers). It is told never to invent facts, and any element whose text holds a
// number that is not in the owner's brief is dropped, so no price, year count, percentage or review can slip in. Everything
// arrives as DRAFT pages the owner must read, edit and publish.
import * as claudeDefault from '../integrations/claude.js';
import { cleanContent } from './blocks.js';
import { importContent } from './store.js';
import { bad } from './rules.js';

const ALLOWED = new Set(['heading', 'text', 'button', 'divider', 'spacer']);
export const MAX_AI_PAGES = 6;

const SYSTEM = [
  'You draft web pages for a small local business from the owner\'s brief. Reply with JSON only, no commentary:',
  '{"pages":[{"title":"...","slug":"...","sections":[{"columns":[{"elements":[{"type":"heading","text":"...","level":1},{"type":"text","text":"..."},{"type":"button","label":"...","href":"next:"}]}]}]}]}',
  'Allowed element types: heading (level 1 to 3), text, button (href is next:, page:<slug>, or a tel: or mailto: address from the brief), divider, spacer.',
  'Use only facts in the brief. Never invent a price, number, year, percentage, award, license, review, name or guarantee. Where a fact is missing, write a plain line the owner can replace.',
  'One H1 per page. Keep each text under 400 characters. Neutral, professional, welcoming wording.',
].join('\n');

const numbersIn = (s) => (String(s).match(/\d[\d,.]*/g) || []).map((n) => n.replace(/[,.]+$/, ''));
export function inventsNumbers(text, brief) {
  const known = new Set(numbersIn(brief));
  return numbersIn(text).some((n) => !known.has(n));
}
export function screenSections(sections, brief) {
  let dropped = 0;
  const out = (Array.isArray(sections) ? sections : []).slice(0, 12).map((s) => ({
    columns: (Array.isArray(s?.columns) ? s.columns : []).slice(0, 3).map((c) => ({
      span: 12 / Math.max(1, Math.min(3, (s.columns || []).length)),
      elements: (Array.isArray(c?.elements) ? c.elements : []).filter((e) => {
        if (!e || !ALLOWED.has(e.type)) { dropped += 1; return false; }
        if (inventsNumbers(`${e.text || ''} ${e.label || ''}`, brief)) { dropped += 1; return false; }
        return true;
      }).map((e) => (e.type === 'button' ? { ...e, href: /^(next:|page:[a-z0-9-]+|tel:\+?[0-9().\-]{3,30}|mailto:[^\s@]+@[^\s@]+)$/i.test(String(e.href || '')) ? e.href : 'next:' } : e)),
    })).filter((c) => c.elements.length),
  })).filter((s) => s.columns.length);
  return { sections: out, dropped };
}

export async function draftPages(scope, input, { llm = claudeDefault } = {}) {
  const brief = String(input.brief || '').trim();
  if (brief.length < 20) bad('Write a few sentences about the business and what the page is for');
  if (brief.length > 3000) bad('Keep the brief under 3,000 characters');
  const count = Math.min(MAX_AI_PAGES, Math.max(1, Number(input.pages) || 1));
  if (!llm.isConfigured()) bad(`Needs an Anthropic key. ${llm.needsClaude ? 'Add ANTHROPIC_API_KEY in the server settings' : 'No AI key is connected'}, then this works.`, 409);
  const reply = await llm.complete({ system: `${SYSTEM}\n\n${llm.BRAND_RULES || ''}`, user: `Brief:\n${brief}\n\nWrite ${count} page${count === 1 ? '' : 's'}.`, maxTokens: 3500 });
  const parsed = llm.parseJsonLoose ? llm.parseJsonLoose(reply.text) : JSON.parse(reply.text);
  const pages = (Array.isArray(parsed?.pages) ? parsed.pages : []).slice(0, count);
  if (!pages.length) bad('The AI did not return any pages. Try again with a clearer brief', 502);
  const made = []; let dropped = 0;
  for (const p of pages) {
    const { sections, dropped: d } = screenSections(p.sections, brief);
    dropped += d;
    if (!sections.length) continue;
    let content;
    try { content = cleanContent({ sections }); } catch { continue; }
    made.push(await importContent(scope, { site_id: input.site_id, title: String(p.title || 'Draft page').slice(0, 160), slug: p.slug, content }));
  }
  if (!made.length) bad('Nothing usable came back. Try again with more detail in the brief', 502);
  return { pages: made.length, dropped, ids: made.map((m) => m.id) };
}
