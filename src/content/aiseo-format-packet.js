// AISEO-172: one supplied asset, five text planning drafts. No network,
// renderer, database, dates, or channel-specific publish action here.
import { isIP } from 'node:net';

export const FORMAT_PACKET_LIMITS = Object.freeze({
  title: 200, sourceText: 12000, canonicalUrl: 2048, readerAction: 260, excerpt: 1200,
});

const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u;
const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|onion|test|invalid|example)$/i;
const DNS_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function publicReference(value) {
  // This is display provenance only. A public-looking name is not evidence
  // the page exists, nor safe to fetch (there is no DNS or HTTP operation).
  if (!/^https?:\/\/[^/?#]/i.test(value) || /[\s\\]/u.test(value)) return null;
  // URL drops empty credentials and explicit default ports; reject those
  // spellings up front along with user info and all bracketed addresses.
  const authority = value.slice(value.indexOf('//') + 2).split(/[/?#]/, 1)[0];
  if (/[\s@:%]/u.test(authority)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, '');
    if (!host || !DNS_HOST.test(host) || isIP(host) || LOCAL_SUFFIX.test(host) ||
        url.username || url.password || url.port) return null;
    return url.href.length <= FORMAT_PACKET_LIMITS.canonicalUrl ? url.href : null;
  } catch {
    return null;
  }
}

function sourceExcerpt(source) {
  if (source.length <= FORMAT_PACKET_LIMITS.excerpt) return { quote: source, clipped: false };
  let end = FORMAT_PACKET_LIMITS.excerpt;
  if (/[\uD800-\uDBFF]/u.test(source.charAt(end - 1))) end--;
  return { quote: source.slice(0, end), clipped: true };
}

const PLAN = [
  ['Website page', [
    'Lead with the reader question answered by the source.',
    'Outline: answer first; supporting evidence next; limitations or missing information last.',
    'Next step: link the verified source and review the page outline before creating a web draft.',
  ]],
  ['Long-form video', [
    'Beat 1: introduce the question. Beat 2: explain the supported answer. Beat 3: show the original evidence and summarize.',
    'Use a placeholder for unrecorded proof; do not represent it as footage that exists.',
    'Next step: make a shot list and confirm permission for people, places, images, and recordings before filming.',
  ]],
  ['Short video clip', [
    'Pick one supported fact, not a compressed version of every point.',
    'Beats: question as the hook; one proof point on screen; one closing takeaway. Plan captions for sound-off viewing.',
    'Next step: read the hook and caption out loud, then mark the exact source line backing the takeaway.',
  ]],
  ['Google Business Profile post', [
    'Open with one customer-relevant point supported by the source. Add a real local/service detail only if the source establishes it.',
    'Use one verified action and an authorized business image; leave missing dates, prices and coverage out.',
    'Next step: check the business profile and destination link before manually preparing a GBP draft.',
  ]],
  ['Social caption', [
    'Use a brief hook, one evidenced takeaway, and one relevant action. Avoid extra promotional claims.',
    'If an approved visual is supplied later, write descriptive alt text for it where supported.',
    'Next step: adapt the caption length and tone to the chosen channel, then verify the asset and claims before review.',
  ]],
];

export function buildFormatPacket(input = {}) {
  const invalid = (errors) => ({ status: 'invalid', errors, sections: [] });
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    return invalid([{ field: 'input', message: 'Enter a title and source text.' }]);
  }
  const errors = [];
  const field = (name, label, { required = false, multiline = false } = {}) => {
    const v = Object.hasOwn(input, name) ? input[name] : undefined;
    if (v == null || v === '') {
      if (required) errors.push({ field: name, message: `Enter ${label}.` });
      return '';
    }
    if (typeof v !== 'string' || v.length > FORMAT_PACKET_LIMITS[name] || UNSAFE_TEXT.test(v) ||
        (!multiline && /[\r\n\t\u2028\u2029]/u.test(v))) {
      errors.push({ field: name, message: `Use valid text up to ${FORMAT_PACKET_LIMITS[name]} characters for ${label}.` });
      return '';
    }
    const s = v.trim();
    if (!s && required) errors.push({ field: name, message: `Enter ${label}.` });
    return multiline && s ? v : s;
  };
  const title = field('title', 'an asset title', { required: true });
  const source = field('sourceText', 'source text', { required: true, multiline: true });
  const reference = field('canonicalUrl', 'the source URL');
  const action = field('readerAction', 'the reader action');
  const url = reference ? publicReference(reference) : '';
  if (reference && !url) {
    errors.push({ field: 'canonicalUrl', message: 'Use a public HTTP or HTTPS source URL without a login or port.' });
  }
  if (errors.length) return invalid(errors);

  const { quote, clipped } = sourceExcerpt(source);
  const sections = PLAN.map(([name, steps]) => ({
    name,
    text: [
      'Draft outline (not ready to publish)',
      `Source asset: ${title}`,
      ...steps,
      action ? `Supplied reader action (verify before use): ${action}` : 'Reader action: [add a verified next step, if appropriate].',
      url ? `Supplied source URL (not checked): ${url}` : 'Source URL: [add a verified public source URL, if available].',
      'Verification: check the quoted facts, dates, names, and permissions before using any copy.',
      clipped ? 'Original source excerpt (truncated; review the full original):' : 'Original source excerpt (as supplied):',
      quote,
    ].join('\n'),
  }));
  return { status: 'ready', errors: [], sections };
}
