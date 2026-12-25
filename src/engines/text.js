// Text engine: readability, keyword density, term extraction from top-10 titles and
// snippets, headline patterns, question detection and keyword clustering. Pure
// functions, no I/O. Used by SEO Writing Assistant, Topic Research, Keyword Explorer
// and Keyword Strategy Builder.
export const STOPWORDS = new Set('a an and are as at be by for from has have he her his how i in is it its of on or our that the their them they this to was we were what when where which who why will with you your near me best top vs versus can do does should get'.split(' '));

export function tokenize(text) {
  return String(text || '').toLowerCase().replace(/[’']/g, '').match(/[a-z0-9][a-z0-9-]*/g) || [];
}

export function sentences(text) {
  return String(text || '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length > 0);
}

export function syllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  const stripped = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const groups = stripped.match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

// Flesch Reading Ease: 206.835 − 1.015 (words/sentences) − 84.6 (syllables/words).
export function fleschReadingEase(text) {
  const words = tokenize(text);
  const sents = sentences(text);
  if (!words.length || !sents.length) return { score: null, words: words.length, sentences: sents.length, syllables: 0, grade: '—' };
  const syl = words.reduce((n, w) => n + syllables(w), 0);
  const score = 206.835 - 1.015 * (words.length / sents.length) - 84.6 * (syl / words.length);
  const s = Math.round(Math.max(0, Math.min(100, score)) * 10) / 10;
  return { score: s, words: words.length, sentences: sents.length, syllables: syl, avgSentence: Number((words.length / sents.length).toFixed(1)), grade: fleschGrade(s) };
}

export function fleschGrade(s) {
  if (s == null) return '—';
  if (s >= 90) return 'very easy (5th grade)';
  if (s >= 80) return 'easy (6th grade)';
  if (s >= 70) return 'fairly easy (7th grade)';
  if (s >= 60) return 'plain English (8th-9th grade)';
  if (s >= 50) return 'fairly difficult (10th-12th grade)';
  if (s >= 30) return 'difficult (college)';
  return 'very difficult (graduate)';
}

export function keywordDensity(text, keyword) {
  const words = tokenize(text);
  const kw = tokenize(keyword);
  if (!words.length || !kw.length) return { count: 0, words: words.length, density: 0 };
  let count = 0;
  for (let i = 0; i + kw.length <= words.length; i++) {
    let ok = true;
    for (let j = 0; j < kw.length; j++) if (words[i + j] !== kw[j]) { ok = false; break; }
    if (ok) count++;
  }
  return { count, words: words.length, density: Number(((count * kw.length) / words.length * 100).toFixed(2)) };
}

// BUG-038: words that never make a useful recommended term (page chrome, filler verbs, general stopwords the keyword
// STOPWORDS above deliberately keep). Used by the recommended-term extractors only, not by keyword relevance.
export const TERM_NOISE = new Set(('read more now provides provide provided offer offers click here learn call today contact us menu skip home page ' +
  'site website info information also may many find see view privacy policy cookie cookies terms rights reserved copyright share posted ' +
  'comments comment reply search sign login log subscribe next previous back close open just like get got make makes made need needs ' +
  'one two first new any all some more most much very well way want could would should into about after over only other own same such ' +
  'than then there these those been being had has have not no yes yet each every').split(' '));
function grams(tokens, n) {
  const out = [];
  for (let i = 0; i + n <= tokens.length; i++) {
    const g = tokens.slice(i, i + n);
    if (g.some((t) => STOPWORDS.has(t) || TERM_NOISE.has(t) || t.length < 3 || /^\d+$/.test(t))) continue;
    out.push(g.join(' '));
  }
  return out;
}

/**
 * extractTerms(docs, { top }) — docs: array of strings (title + snippet of each top-10
 * result). Returns terms sorted by document frequency then total frequency:
 * [{ term, df, tf }]. Unigrams and bigrams; a term must appear in at least 2 docs.
 */
export function extractTerms(docs, { top = 30, minDf = 2 } = {}) {
  const df = new Map();
  const tf = new Map();
  for (const d of docs) {
    const t = tokenize(d);
    const seen = new Set([...grams(t, 1), ...grams(t, 2)]);
    for (const g of [...grams(t, 1), ...grams(t, 2)]) tf.set(g, (tf.get(g) || 0) + 1);
    for (const g of seen) df.set(g, (df.get(g) || 0) + 1);
  }
  return [...df.entries()]
    .filter(([, n]) => n >= Math.min(minDf, docs.length))
    .map(([term, n]) => ({ term, df: n, tf: tf.get(term) || 0 }))
    .sort((a, b) => b.df - a.df || b.tf - a.tf || a.term.localeCompare(b.term))
    .slice(0, top);
}

export function termCoverage(text, terms) {
  const t = tokenize(text).join(' ');
  return terms.map((x) => {
    const re = new RegExp(`(?:^| )${x.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`, 'g');
    const count = (t.match(re) || []).length;
    return { ...x, inDraft: count, status: count > 0 ? 'used' : 'missing' };
  });
}

export const QUESTION_RE = /^(who|what|when|where|why|how|which|can|does|do|is|are|should|will|could|would)\b/i;
export function isQuestion(keyword) {
  return QUESTION_RE.test(String(keyword || '').trim());
}

export function headlinePattern(title) {
  const t = String(title || '');
  if (/^\d+\s/.test(t) || /\b\d+\s+(ways|tips|steps|reasons|things|best|ideas|examples)\b/i.test(t)) return 'listicle';
  if (/^how to\b|\bhow to\b/i.test(t)) return 'how-to';
  if (/\?\s*$/.test(t) || QUESTION_RE.test(t)) return 'question';
  if (/\bvs\.?\b|\bversus\b/i.test(t)) return 'comparison';
  if (/\b(cost|price|pricing|how much)\b/i.test(t)) return 'cost';
  if (/\b(best|top)\b/i.test(t)) return 'best-of';
  if (/\b(guide|complete|ultimate)\b/i.test(t)) return 'guide';
  if (/\b(20\d\d)\b/.test(t)) return 'year-stamped';
  if (/:/.test(t)) return 'colon';
  return 'plain';
}

/**
 * clusterKeywords(rows) — rows: [{ keyword, volume }]. Groups keywords by their most
 * frequent non-stopword token (the "common word"), the way a keyword-magic style Groups
 * panel does. Returns clusters sorted by total volume; each has a pillar (highest
 * volume) and subpages (the rest). Keywords whose only tokens are stopwords land in
 * 'other'.
 */
export function clusterKeywords(rows, { minSize = 1 } = {}) {
  const tokenSets = rows.map((r) => new Set(tokenize(r.keyword).filter((t) => !STOPWORDS.has(t) && t.length >= 3)));
  const freq = new Map();
  for (const s of tokenSets) for (const t of s) freq.set(t, (freq.get(t) || 0) + 1);
  const seedTokens = new Set(tokenize(rows.seed || '').filter((t) => !STOPWORDS.has(t)));
  const groups = new Map();
  rows.forEach((r, i) => {
    let best = null;
    let bestN = 0;
    for (const t of tokenSets[i]) {
      if (seedTokens.has(t) && tokenSets[i].size > 1) continue; // the seed word groups everything; prefer the modifier
      const n = freq.get(t) || 0;
      if (n > bestN || (n === bestN && best && t < best)) { best = t; bestN = n; }
    }
    if (!best) for (const t of tokenSets[i]) { best = t; break; }
    const key = best || 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  });
  const clusters = [...groups.entries()].map(([name, members]) => {
    const sorted = [...members].sort((a, b) => (b.volume || 0) - (a.volume || 0));
    return { name, size: sorted.length, volume: sorted.reduce((n, r) => n + (r.volume || 0), 0), pillar: sorted[0], subpages: sorted.slice(1), keywords: sorted };
  }).filter((c) => c.size >= minSize);
  clusters.sort((a, b) => b.volume - a.volume || b.size - a.size);
  return clusters;
}

// ---------- Phase F step 8/13 additions ----------

// Filler words the writing assistant flags (Semrush SEO Writing Assistant "filler words" check).
export const FILLER_WORDS = ['very', 'really', 'just', 'actually', 'basically', 'literally', 'quite', 'simply', 'perhaps', 'somewhat', 'stuff', 'things', 'kind of', 'sort of'];
export function fillerWords(text) {
  const lower = ` ${String(text || '').toLowerCase().replace(/[^a-z' ]+/g, ' ')} `;
  const found = [];
  let count = 0;
  for (const w of FILLER_WORDS) {
    const n = lower.split(` ${w} `).length - 1;
    if (n > 0) { found.push({ word: w, count: n }); count += n; }
  }
  return { count, found: found.sort((a, b) => b.count - a.count) };
}

// Tone of voice from surface markers: contractions, first/second person, exclamation marks vs
// long formal sentences. A proxy for Semrush's very casual ... very formal scale, not a model.
export function toneOfVoice(text) {
  const t = String(text || '');
  const words = tokenize(t);
  if (words.length < 20) return { label: '—', score: null };
  const contractions = (t.match(/\b\w+'(?:s|t|re|ve|ll|d|m)\b/gi) || []).length;
  const persons = words.filter((w) => ['i', 'we', 'you', 'your', 'our', 'my', 'us'].includes(w)).length;
  const bangs = (t.match(/!/g) || []).length;
  const avgSent = words.length / Math.max(1, sentences(t).length);
  // 0 = very casual, 10 = very formal
  let score = 6 - (contractions / words.length) * 60 - (persons / words.length) * 15 - bangs * 0.5 + Math.max(0, avgSent - 18) * 0.15;
  score = Math.max(0, Math.min(10, Math.round(score * 10) / 10));
  const label = score < 2.5 ? 'very casual' : score < 4.5 ? 'casual' : score < 6.5 ? 'neutral' : score < 8.5 ? 'formal' : 'very formal';
  return { label, score };
}

// 0-10 writing score in the shape of Semrush's overall/readability/SEO/tone/originality set.
// Originality is not measured (needs a web index); the overall score averages what is.
export function writingScore({ flesch, coverage, density, filler, tone, words }) {
  const clamp = (n) => Math.max(0, Math.min(10, Math.round(n * 10) / 10));
  const readability = flesch?.score == null ? null : clamp(10 - Math.abs(flesch.score - 65) / 6);
  let seo = null;
  if (coverage && coverage.total) {
    seo = (coverage.used / coverage.total) * 10;
    if (density && density.density > 3) seo -= Math.min(3, (density.density - 3));
    if (density && density.count === 0) seo -= 2;
    seo = clamp(seo);
  }
  const toneScore = tone?.score == null ? null : clamp(10 - Math.abs(tone.score - 5) * 1.6);
  const fillerPenalty = words ? Math.min(2, (filler?.count || 0) / Math.max(1, words) * 100) : 0;
  const parts = [readability, seo, toneScore].filter((x) => x != null);
  const overall = parts.length ? clamp(parts.reduce((a, b) => a + b, 0) / parts.length - fillerPenalty) : null;
  return { overall, readability, seo, tone: toneScore, originality: null, stuffing: !!(density && density.density > 3) };
}

// The four Keyword Strategy Builder presets. Each takes plan rows { keyword, volume, kd, intent }.
export const STRATEGY_PRESETS = {
  'best': { label: 'Best for strategy', test: (r) => (r.volume || 0) >= 50 && (r.kd == null || r.kd <= 60), sort: (a, b) => (b.volume || 0) - (a.volume || 0) },
  'easy': { label: 'Easy start', test: (r) => r.kd != null && r.kd <= 30 && (r.volume || 0) >= 10, sort: (a, b) => (b.volume || 0) - (a.volume || 0) },
  'conversions': { label: 'Quick conversions', test: (r) => ['commercial', 'transactional'].includes(r.intent), sort: (a, b) => (b.volume || 0) - (a.volume || 0) },
  'traffic': { label: 'More potential traffic', test: () => true, sort: (a, b) => (b.volume || 0) - (a.volume || 0) },
};
export function applyPreset(rows, key) {
  const p = STRATEGY_PRESETS[key];
  if (!p) return rows;
  return rows.filter(p.test).sort(p.sort);
}
export function intentMix(rows) {
  const m = new Map();
  for (const r of rows) { const k = r.intent || 'unknown'; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].map(([intent, keywords]) => ({ intent, keywords, share: Math.round((keywords / Math.max(1, rows.length)) * 100) })).sort((a, b) => b.keywords - a.keywords);
}

// Sensor score bands (Semrush: 0-2 low, 2-5 normal, 5-8 high, 8-10 very high).
export function volatilityBand(score) {
  if (score == null) return '—';
  if (score < 2) return 'low';
  if (score < 5) return 'normal';
  if (score < 8) return 'high';
  return 'very high';
}
