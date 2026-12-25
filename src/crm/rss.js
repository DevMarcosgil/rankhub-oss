// GHL parity lane 12 (2026-10-19), RSS email campaigns: a small RSS 2.0 / Atom reader and the fetch that feeds it. No dependency.
// The text is pulled out with a tokenizer, not parsed as HTML: tags are removed, entities decoded, and every value capped, so
// nothing from a feed can add markup to an email (the block builder escapes text again on render).
import https from 'node:https';
import http from 'node:http';
import { resolvePublic } from './webhooks.js';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '...', mdash: '-', ndash: '-', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"' };
const decode = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(cp) && cp > 31 && cp < 0x10ffff ? String.fromCodePoint(cp) : ''; }
  return ENT[e.toLowerCase()] ?? m;
});
const cdata = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
export const plain = (s, max = 400) => decode(cdata(s).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, max);
const tagText = (block, name) => { const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block); return m ? m[1] : ''; };
const httpUrl = (s) => { const v = decode(cdata(s)).trim(); try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) ? u.href.slice(0, 500) : ''; } catch { return ''; } };

// Returns { title, items: [{ guid, title, link, summary, published }] } for RSS 2.0 (<item>) or Atom (<entry>). Items without a
// title or without an http(s) link are dropped. At most 50 items.
export function parseFeed(xml) {
  const text = String(xml || '').slice(0, 2000000);
  const atom = /<feed[\s>]/i.test(text) && /<entry[\s>]/i.test(text);
  const blocks = [...text.matchAll(atom ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map((m) => m[1]).slice(0, 50);
  const head = text.slice(0, Math.max(0, text.search(atom ? /<entry[\s>]/i : /<item[\s>]/i)) || 4000);
  const items = [];
  for (const b of blocks) {
    const title = plain(tagText(b, 'title'), 200);
    let link = '';
    if (atom) {
      const links = [...b.matchAll(/<link\b([^>]*)>/gi)].map((m) => m[1]);
      const alt = links.find((a) => !/rel\s*=/.test(a) || /rel\s*=\s*["']alternate["']/i.test(a)) || links[0] || '';
      link = httpUrl((/href\s*=\s*["']([^"']+)["']/i.exec(alt) || [])[1] || '');
    } else link = httpUrl(tagText(b, 'link')) || httpUrl(tagText(b, 'guid'));
    const guid = plain(tagText(b, atom ? 'id' : 'guid'), 300) || link;
    const summary = plain(tagText(b, atom ? 'summary' : 'description') || tagText(b, 'content:encoded') || tagText(b, 'content'), 400);
    const published = plain(tagText(b, atom ? 'updated' : 'pubDate') || tagText(b, 'published'), 60);
    if (title && link && guid) items.push({ guid: guid.slice(0, 300), title, link, summary, published });
  }
  return { title: plain(tagText(head, 'title'), 120), items };
}

// GET a feed from a public host only (the address is resolved first and refused when private), no redirects, 1 MB, 10 s.
export async function fetchFeed(rawUrl, { lookup, timeoutMs = 10000, maxBytes = 1000000 } = {}) {
  const { url: u, address, family } = await resolvePublic(rawUrl, lookup ? { lookup } : {});
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`, method: 'GET', servername: u.hostname,
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
      headers: { 'user-agent': 'RankHub-Feed/1', accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1' }, timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); reject(new Error(`The feed answered ${res.statusCode}`)); return; }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > maxBytes) { req.destroy(new Error('The feed is larger than 1 MB')); return; } chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('The feed took too long to answer')));
    req.on('error', reject);
    req.end();
  });
}

// Blocks for an email from new items: a heading, then a title, a short summary and a Read more button per item.
export function blocksFromItems(heading, items) {
  const blocks = [{ type: 'heading', text: String(heading).slice(0, 200) || 'New posts', level: 1, align: 'left' }];
  for (const it of items) {
    blocks.push({ type: 'heading', text: it.title.slice(0, 200), level: 2, align: 'left' });
    if (it.summary) blocks.push({ type: 'text', text: it.summary.slice(0, 400), align: 'left' });
    blocks.push({ type: 'button', label: 'Read more', url: it.link, align: 'left' });
    blocks.push({ type: 'divider' });
  }
  return blocks;
}
