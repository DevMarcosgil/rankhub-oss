// Bringing a page in from a web address (GHL parity wave 2, lane 11: step import, ClickFunnels-style page import, blog
// importer, WordPress migration). A public page is fetched through the SSRF-safe fetcher, its visible text, headings, images,
// buttons and videos are turned into RankHub page elements, and nothing from the source (scripts, styles, forms, tracking) is
// kept. The owner always imports their OWN page; the result is a draft they edit. pure: htmlToContent(html, baseUrl).
import * as cheerio from 'cheerio';
import { safeFetch } from '../util/safe-fetch.js';
import { cleanContent, LIMITS } from './blocks.js';
import { parseVideo } from './rules.js';

const SKIP = 'script,style,noscript,template,svg,nav,footer,aside,form,header,iframe[src*="googletagmanager"],[hidden],[aria-hidden="true"]';
const abs = (u, base) => { try { const x = new URL(u, base); return x.protocol === 'https:' ? x.toString() : ''; } catch { return ''; } };
const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

export function htmlToContent(html, baseUrl) {
  const $ = cheerio.load(String(html).slice(0, 3 * 1024 * 1024));
  const title = clean($('title').first().text(), 160) || clean($('h1').first().text(), 160) || 'Imported page';
  const description = clean($('meta[name="description"]').attr('content'), 320);
  const canonical = abs($('link[rel="canonical"]').attr('href'), baseUrl);
  const ogImage = abs($('meta[property="og:image"]').attr('content'), baseUrl);
  const root = $('main').first().length ? $('main').first() : ($('article').first().length ? $('article').first() : $('body'));
  root.find(SKIP).remove();
  const elements = [];
  let buffer = [];
  const flush = () => { if (buffer.length) { elements.push({ type: 'text', text: buffer.join('\n\n').slice(0, 6000) }); buffer = []; } };
  const walk = (node) => {
    $(node).children().each((_, el) => {
      const tag = el.tagName?.toLowerCase();
      const $el = $(el);
      if (/^h[1-6]$/.test(tag)) { flush(); const t = clean($el.text(), 200); if (t) elements.push({ type: 'heading', text: t, level: Number(tag[1]) }); }
      else if (tag === 'p' || tag === 'blockquote') { const t = clean($el.text(), 1500); if (t) buffer.push(t); }
      else if (tag === 'ul' || tag === 'ol') { const items = $el.children('li').map((_i, li) => clean($(li).text(), 300)).get().filter(Boolean).slice(0, 20); if (items.length) buffer.push(items.join('\n')); }
      else if (tag === 'img') { flush(); const src = abs($el.attr('src') || $el.attr('data-src'), baseUrl); if (src && !/pixel|spacer|tracking|1x1/i.test(src)) elements.push({ type: 'image', src, alt: clean($el.attr('alt'), 200) }); }
      else if (tag === 'a' && /\b(btn|button)\b/i.test($el.attr('class') || '')) { flush(); const h = abs($el.attr('href'), baseUrl); const t = clean($el.text(), 80); if (h && t) elements.push({ type: 'button', label: t, href: h }); }
      else if (tag === 'video') { flush(); const s = abs($el.attr('src') || $el.find('source').first().attr('src'), baseUrl); if (s && parseVideo(s)) elements.push({ type: 'video', url: s }); }
      else if (tag === 'iframe') { flush(); const s = abs($el.attr('src'), baseUrl); if (s && parseVideo(s)) elements.push({ type: 'video', url: s }); }
      else walk(el);
    });
  };
  walk(root[0]);
  flush();
  const kept = elements.slice(0, LIMITS.elements * 3);
  const sections = [];
  for (let i = 0; i < kept.length; i += LIMITS.elements) {
    sections.push({ pad: 'medium', width: 'normal', columns: [{ span: 12, elements: kept.slice(i, i + LIMITS.elements) }] });
  }
  if (!sections.length) sections.push({ columns: [{ span: 12, elements: [{ type: 'text', text: 'Nothing readable was found on that page.' }] }] });
  return { title, sections, seo: { title, description, canonical: '', og_image: ogImage }, canonical };
}

// Fetch a public page and turn it into cleaned page content. `fetcher` is injected so tests never touch the network.
export async function pageFromUrl(url, { fetcher = safeFetch } = {}) {
  let u;
  try { u = new URL(String(url).trim()); } catch { throw Object.assign(new Error('Enter the full address, starting with https://'), { crm: true, statusCode: 400 }); }
  if (u.protocol !== 'https:') throw Object.assign(new Error('The address must start with https://'), { crm: true, statusCode: 400 });
  let res;
  try { res = await fetcher(u.toString(), { maxBytes: 3 * 1024 * 1024, timeoutMs: 15000, headers: { 'User-Agent': 'RankHub page import', Accept: 'text/html' } }); }
  catch (e) { throw Object.assign(new Error(`Could not fetch that page: ${String(e.message).slice(0, 120)}`), { crm: true, statusCode: 502 }); }
  if (res.status >= 400) throw Object.assign(new Error(`That page answered ${res.status}`), { crm: true, statusCode: 502 });
  if (!/html/i.test(res.headers.get('content-type') || '')) throw Object.assign(new Error('That address is not a web page'), { crm: true, statusCode: 400 });
  const parsed = htmlToContent(await res.text(), u.toString());
  const content = cleanContent({ sections: parsed.sections, seo: { title: parsed.seo.title, description: parsed.seo.description, og_image: parsed.seo.og_image } });
  return { title: parsed.title, content, source: u.toString() };
}
