import { safeFetch } from '../util/safe-fetch.js';
// Small text engine shared by Content, Ads and Local tools: html -> text, headings,
// word count, term frequency, Flesch reading ease, and a capped page fetch.
// Pure functions except fetchPage (fetch is injectable through deps.fetch for tests).
import * as cheerio from 'cheerio';
import { TERM_NOISE } from './text.js';

export const deps = { fetch: (...a) => safeFetch(...a) };

export const STOPWORDS = new Set(('a an and are as at be by for from has have he her his how i if in into is it its of on or ' +
  'our so than that the their them then there these they this to us was we were what when where which who why will with you your ' +
  'about after all also am any been but can could did do does each get had here just like more most much my no not now only other ' +
  'over own said same she should some such very via want way well would yes yet').split(' '));

export function tokenize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9'\s-]/g, ' ').split(/\s+/).map((w) => w.replace(/^['-]+|['-]+$/g, '')).filter((w) => w.length > 1);
}

export function wordCount(text) {
  return tokenize(text).length;
}

// Strips nav/script/style, returns the visible text plus title and headings.
export function htmlToText(html) {
  const $ = cheerio.load(String(html || ''));
  $('script, style, noscript, svg, iframe, nav, footer, header, template').remove();
  const title = $('title').first().text().trim();
  const metaDescription = $('meta[name="description"]').attr('content')?.trim() || '';
  const headings = [];
  $('h1, h2, h3').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t) headings.push({ level: Number(el.tagName.slice(1)), text: t });
  });
  $('p, h1, h2, h3, h4, h5, h6, li, br, td, th, div, section, article, tr, blockquote, pre').each((_, el) => { $(el).prepend(' ').append(' '); });
  const root = $('main').length ? $('main') : $('body');
  const text = root.text().replace(/\s+/g, ' ').trim();
  return { title, metaDescription, headings, text, wordCount: wordCount(text) };
}

// Counts of single words and two-word phrases, stopwords excluded.
export function termFrequency(text, { min = 1, phrases = true } = {}) {
  const words = tokenize(text);
  const counts = new Map();
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const noise = (x) => STOPWORDS.has(x) || TERM_NOISE.has(x); // BUG-038: page chrome ('read more', 'provides') is not a term
    if (!noise(w) && !/^\d+$/.test(w)) counts.set(w, (counts.get(w) || 0) + 1);
    if (phrases && i + 1 < words.length) {
      const w2 = words[i + 1];
      if (!noise(w) && !noise(w2)) {
        const p = `${w} ${w2}`;
        counts.set(p, (counts.get(p) || 0) + 1);
      }
    }
  }
  return [...counts.entries()].filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1]).map(([term, count]) => ({ term, count }));
}

// Terms that appear across several documents (e.g. top-10 snippets): returns
// [{ term, docs, count }] sorted by document frequency then total count.
export function sharedTerms(texts, { minDocs = 2, limit = 40 } = {}) {
  const docFreq = new Map();
  const total = new Map();
  for (const t of texts) {
    const seen = new Set();
    for (const { term, count } of termFrequency(t)) {
      total.set(term, (total.get(term) || 0) + count);
      if (!seen.has(term)) { seen.add(term); docFreq.set(term, (docFreq.get(term) || 0) + 1); }
    }
  }
  return [...docFreq.entries()].filter(([, d]) => d >= minDocs).map(([term, docs]) => ({ term, docs, count: total.get(term) })).sort((a, b) => b.docs - a.docs || b.count - a.count).slice(0, limit);
}

// Coverage of target terms in a page text: [{ term, docs, onPage, status }] + percent.
export function coverage(pageText, targets) {
  const tf = new Map(termFrequency(pageText).map((t) => [t.term, t.count]));
  const rows = targets.map((t) => { const onPage = tf.get(t.term) || 0; return { ...t, onPage, status: onPage ? 'covered' : 'missing' }; });
  const covered = rows.filter((r) => r.onPage).length;
  return { rows, percent: rows.length ? Math.round((covered / rows.length) * 100) : null };
}

// Syllable estimate (English heuristic). Good enough for Flesch on web copy.
export function countSyllables(word) {
  let w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const groups = w.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

export function sentenceCount(text) {
  const parts = String(text || '').split(/[.!?]+(?:\s|$)/).map((s) => s.trim()).filter((s) => s.length > 0);
  return Math.max(1, parts.length);
}

// Flesch Reading Ease: 206.835 - 1.015 (words/sentences) - 84.6 (syllables/words).
export function flesch(text) {
  const words = tokenize(text);
  if (!words.length) return { score: null, grade: 'no text', words: 0, sentences: 0, syllables: 0 };
  const sentences = sentenceCount(text);
  const syllables = words.reduce((n, w) => n + countSyllables(w), 0);
  const score = Math.round((206.835 - 1.015 * (words.length / sentences) - 84.6 * (syllables / words.length)) * 10) / 10;
  return { score, grade: fleschGrade(score), words: words.length, sentences, syllables };
}

export function fleschGrade(score) {
  if (score == null) return 'no text';
  if (score >= 90) return 'very easy (5th grade)';
  if (score >= 80) return 'easy (6th grade)';
  if (score >= 70) return 'fairly easy (7th grade)';
  if (score >= 60) return 'standard (8th-9th grade)';
  if (score >= 50) return 'fairly difficult (10th-12th grade)';
  if (score >= 30) return 'difficult (college)';
  return 'very difficult (graduate)';
}

// Fetches a page as text with a timeout and a size cap. Never follows more than 5 redirects.
export async function fetchPage(url, { timeoutMs = 15000, maxBytes = 2_000_000 } = {}) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs can be fetched.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await deps.fetch(u.toString(), { redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RankHub/1.0; +https://ops.example.com)', Accept: 'text/html,*/*;q=0.8' } });
    const type = res.headers.get('content-type') || '';
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (type && !/text\/html|application\/xhtml|text\/plain/.test(type)) throw new Error(`Not an HTML page (${type.split(';')[0]}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { html: buf.subarray(0, maxBytes).toString('utf8'), status: res.status, bytes: buf.length, finalUrl: res.url || u.toString() };
  } finally {
    clearTimeout(timer);
  }
}
