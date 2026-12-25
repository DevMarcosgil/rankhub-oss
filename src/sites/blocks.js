// Page content for native sites (GHL parity wave 2, lane 11). A page is JSON, never HTML:
//   content = { sections: [ { id, anchor, bg, ..., columns: [ { span, elements: [ { id, type, ...props } ] } ] } ],
//               popup, seo, head_code, css }
// ELEMENTS is the one description of every element: cleanContent() validates against it, renderPage() draws from it, and
// the staff builder (public/sites-builder.js) builds its forms from it, so the three cannot drift apart.
// Pure: no database, no network. References to other records (forms, timers, products ...) arrive already resolved in
// `ctx`; an unresolved reference renders nothing rather than guessing.
import crypto from 'node:crypto';
import { qrSvg } from '../field/qr.js';
import * as R from './rules.js';
import { esc, bad } from './rules.js';
import { COMMON_FIELDS, cleanCommon, commonStyle, commonAttrs, commonClasses, parseEmbed, embedIframe, bgVideo, fillHtml, fillHref, cleanSchema, cleanBusiness, autoSchema, ldScript, cookieBanner, bannerApplies, gatedCode, richBlocks, SOCIAL, SLIDER_MODES, BUTTON_ACTIONS } from './w53-rules.js';
import { renderW53Element, W53_CSS, W53_JS } from './w53-render.js';
import { ratingText } from './store-w65-rules.js';

export const LIMITS = { sections: 40, columns: 4, elements: 30, bytes: 400000 };
export const FONTS = { system: 'system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif', serif: 'Georgia,"Times New Roman",serif', rounded: '"Trebuchet MS","Segoe UI",Verdana,sans-serif' };
const ALIGN = ['left', 'center', 'right'];
const F = (key, label, type, extra = {}) => ({ key, label, type, ...extra });
const common = [F('hide_mobile', 'Hide on phones', 'bool'), F('hide_desktop', 'Hide on computers', 'bool')];

export const QR_KINDS = ['url', 'vcard', 'review', 'call', 'sms', 'email', 'form', 'pay'];
export const QR_WEB_KINDS = ['url', 'review', 'form', 'pay'];
export const ELEMENTS = {
  heading: { label: 'Heading', fields: [F('text', 'Text', 'text', { max: 200, required: true }), F('level', 'Heading level (H1 to H6)', 'select', { options: [1, 2, 3, 4, 5, 6], def: 2 }), F('align', 'Align', 'select', { options: ALIGN, def: 'left' }), F('anchor', 'Anchor (for #links)', 'text', { max: 60 })] },
  text: { label: 'Text', fields: [F('text', 'Text (blank line starts a paragraph; **bold**; [label](https://link))', 'area', { max: 6000, required: true }), F('align', 'Align', 'select', { options: ALIGN, def: 'left' })] },
  image: { label: 'Image', fields: [F('src', 'Image address (https://)', 'media', { required: true }), F('alt', 'Describe the image', 'text', { max: 200 }), F('link', 'Link when clicked', 'href'), F('download_name', 'Make the link a download with this file name (blank = no)', 'text', { max: 80 }), F('width', 'Width in pixels (0 = full)', 'int', { min: 0, max: 1600, def: 0 })] },
  button: { label: 'Button', fields: [F('label', 'Label', 'text', { max: 80, required: true }), F('action', 'What it does', 'select', { options: BUTTON_ACTIONS, def: 'link' }), F('href', 'Goes to, or the file to download (https://, page:slug, next:, #anchor, tel:, sms:, mailto:)', 'href'), F('download_name', 'File name when it downloads', 'text', { max: 80 }), F('toggle_targets', 'Elements to show or hide (their ids, space separated)', 'text', { max: 120 }), F('toggle_mode', 'Show or hide', 'select', { options: ['toggle', 'show', 'hide'], def: 'toggle' }), F('style', 'Style', 'select', { options: ['solid', 'outline'], def: 'solid' }), F('align', 'Align', 'select', { options: ALIGN, def: 'left' }), F('track', 'Count clicks as a conversion', 'bool')] },
  divider: { label: 'Divider', fields: [] },
  spacer: { label: 'Space', fields: [F('height', 'Height in pixels', 'int', { min: 4, max: 400, def: 32 })] },
  video: { label: 'Video', fields: [F('url', 'YouTube, Vimeo, Wistia, Loom or .mp4/.webm address, or a pasted Wistia or Loom embed code', 'embed', { required: true, max: 1500 }), F('title', 'Title for screen readers', 'text', { max: 120 })] },
  form: { label: 'Form or survey', fields: [F('form_token', 'Form', 'ref', { ref: 'form', required: true }), F('height', 'Height in pixels', 'int', { min: 200, max: 1600, def: 640 })] },
  gallery: { label: 'Photo gallery', fields: [F('columns', 'Columns', 'select', { options: [2, 3, 4], def: 3 }), F('images', 'Photos', 'list', { max: 24, item: [F('src', 'Image address (https://)', 'media', { required: true }), F('alt', 'Describe the image', 'text', { max: 200 }), F('caption', 'Caption', 'text', { max: 160 })] })] },
  pricing: { label: 'Pricing table', fields: [F('plans', 'Plans (you type every price; nothing is filled in for you)', 'list', { max: 4, item: [F('name', 'Plan name', 'text', { max: 80, required: true }), F('price', 'Price text', 'text', { max: 40 }), F('period', 'Per', 'text', { max: 30 }), F('features', 'Features (one per line)', 'lines', { max: 10, each: 120 }), F('cta_label', 'Button label', 'text', { max: 60 }), F('cta_href', 'Button goes to', 'href'), F('highlight', 'Highlight this plan', 'bool')] })] },
  rating: { label: 'Rating', fields: [F('question', 'Question', 'text', { max: 160, required: true }), F('thanks', 'Thank-you line', 'text', { max: 120, def: 'Thank you.' })] },
  countdown: { label: 'Countdown timer', fields: [F('timer_id', 'Timer', 'ref', { ref: 'timer', required: true }), F('label', 'Line above the clock', 'text', { max: 120 }), F('ended', 'Line when it ends', 'text', { max: 120, def: 'This offer has ended.' })] },
  qr: { label: 'QR code', fields: [F('kind', 'Kind', 'select', { options: QR_KINDS, def: 'url' }), F('url', 'Address (https://) for web, review, form and payment codes', 'href'), F('name', 'Contact name', 'text', { max: 80 }), F('phone', 'Phone (contact card, call and text codes)', 'text', { max: 30 }), F('email', 'Email (contact card and email codes)', 'text', { max: 120 }), F('message', 'Text message or email subject (text and email codes)', 'text', { max: 160 }), F('org', 'Business', 'text', { max: 80 }), F('size', 'Size in pixels', 'int', { min: 80, max: 600, def: 180 }), F('track', 'Count scans (web, review, form and payment codes)', 'bool'), F('caption', 'Caption', 'text', { max: 120 })] },
  product: { label: 'Product', fields: [F('product_id', 'Product', 'ref', { ref: 'product', required: true }), F('button_label', 'Button label', 'text', { max: 60, def: 'Add to cart' }), F('show_description', 'Show description', 'bool')] },
  order_form: { label: 'Order form', fields: [F('product_ids', 'Products offered', 'ref', { ref: 'products', required: true }), F('steps', 'Steps', 'select', { options: [1, 2], def: 1 }), F('button_label', 'Button label', 'text', { max: 60, def: 'Place order' }), F('ask_address', 'Ask for a shipping address', 'bool'), F('thanks_to', 'After the order go to', 'href', { def: 'next:' })] },
  chat: { label: 'Inline chat', fields: [F('widget_token', 'Chat widget', 'ref', { ref: 'widget', required: true }), F('height', 'Height in pixels', 'int', { min: 240, max: 900, def: 420 })] },
  webinar_register: { label: 'Webinar sign-up', fields: [F('webinar_id', 'Webinar', 'ref', { ref: 'webinar', required: true }), F('button_label', 'Button label', 'text', { max: 60, def: 'Save my seat' })] },
  webinar_player: { label: 'Webinar player', fields: [F('webinar_id', 'Webinar', 'ref', { ref: 'webinar', required: true })] },
  blog_list: { label: 'Latest posts', fields: [F('count', 'How many', 'int', { min: 1, max: 24, def: 6 }), F('show_excerpt', 'Show a short summary', 'bool'), F('category', 'Only this category (its address, like tips)', 'text', { max: 60 }), F('author', 'Only this author (their address, like jane-doe)', 'text', { max: 60 }), F('featured_first', 'Put the featured post first', 'bool')] },
  instagram_feed: { label: 'Instagram feed', fields: [F('count', 'How many pictures', 'int', { min: 1, max: 12, def: 6 }), F('columns', 'Columns', 'select', { options: [2, 3, 4, 6], def: 3 }), F('show_caption', 'Show the caption', 'bool')] },
  google_reviews: { label: 'Google reviews', fields: [F('heading', 'Line above (optional)', 'text', { max: 120 }), F('count', 'How many (up to 6)', 'int', { min: 1, max: 6, def: 3 }), F('show_names', 'Show the reviewer first name and last initial (off = no name)', 'bool')] },
  photo_showcase: { label: 'Project photos', fields: [F('heading', 'Line above (optional)', 'text', { max: 120 }), F('count', 'How many (up to 12)', 'int', { min: 1, max: 12, def: 6 })] },
  richtext: { label: 'Rich text', fields: [F('text', 'Text (a line starting "> " is a quote; "- " or "1. " starts a list, indent 2 spaces to nest; three backticks fence code; ==highlight==; **bold**; [label](https://link); {{url.name|default}} fills from the address)', 'area', { max: 8000, required: true }), F('highlight', 'Highlight color (#rrggbb)', 'color', { def: '' }), F('align', 'Align', 'select', { options: ALIGN, def: 'left' })] },
  counter: { label: 'Number counter', fields: [F('value', 'Number to count up to', 'int', { min: 0, max: 1000000000, def: 100 }), F('prefix', 'Before the number', 'text', { max: 12 }), F('suffix', 'After the number', 'text', { max: 12 }), F('label', 'Label under it', 'text', { max: 120 }), F('duration', 'Count time in milliseconds', 'int', { min: 300, max: 5000, def: 1500 }), F('align', 'Align', 'select', { options: ALIGN, def: 'left' })] },
  progress: { label: 'Progress bar', fields: [F('label', 'Label', 'text', { max: 120 }), F('percent', 'Percent filled (0 to 100)', 'int', { min: 0, max: 100, def: 50 }), F('show_percent', 'Show the percent', 'bool'), F('color', 'Bar color (#rrggbb)', 'color', { def: '' })] },
  social: { label: 'Social icons', fields: [F('items', 'Profiles', 'list', { max: 10, item: [F('network', 'Network', 'select', { options: SOCIAL, def: 'facebook' }), F('url', 'Profile address (https://)', 'href', { required: true })] }), F('size', 'Size in pixels', 'int', { min: 24, max: 80, def: 40 }), F('align', 'Align', 'select', { options: ALIGN, def: 'left' })] },
  slider: { label: 'Slider, logos or carousel', fields: [F('mode', 'Kind', 'select', { options: SLIDER_MODES, def: 'slider' }), F('per_view', 'Pictures at once (carousel, 2 to 4)', 'int', { min: 2, max: 4, def: 3 }), F('autoplay', 'Move on its own', 'bool'), F('label', 'Name for screen readers', 'text', { max: 80 }), F('images', 'Pictures', 'list', { max: 24, item: [F('src', 'Image address (https://)', 'media', { required: true }), F('alt', 'Describe the image', 'text', { max: 200 }), F('caption', 'Caption', 'text', { max: 160 }), F('link', 'Link when clicked', 'href')] })] },
  testimonial: { label: 'Testimonials', fields: [F('layout', 'Layout', 'select', { options: ['cards', 'single'], def: 'cards' }), F('items', 'Testimonials (type only what customers really said)', 'list', { max: 12, item: [F('quote', 'What they said', 'text', { max: 500, required: true }), F('name', 'Name', 'text', { max: 80, required: true }), F('role', 'Role or town', 'text', { max: 80 }), F('stars', 'Stars (0 to 5, 0 = none)', 'int', { min: 0, max: 5, def: 0 }), F('photo', 'Photo address (https://)', 'media')] })] },
  row: { label: 'Nested columns', fields: [] },
  saved: { label: 'Saved section', fields: [F('section_id', 'Saved section', 'ref', { ref: 'saved', required: true })] },
};
const ELEMENT_TYPES = Object.keys(ELEMENTS);

const newId = () => crypto.randomBytes(4).toString('hex');
const validId = (v) => (/^[a-f0-9]{8}$/.test(String(v)) ? String(v) : newId());
const idList = (v, max = 12) => {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/[,\s]+/);
  const out = arr.map((x) => String(x).trim()).filter(Boolean);
  if (out.some((x) => !/^\d{1,15}$/.test(x))) bad('Product choices are invalid');
  return [...new Set(out)].slice(0, max);
};

function cleanField(def, v) {
  const label = def.label.replace(/\s*\(.*$/, '');
  switch (def.type) {
    case 'text': { const s = R.text(v, { max: def.max || 200, label }); if (def.required && !s) bad(`${label} is required`); return s || def.def || ''; }
    case 'area': { const s = R.text(v, { max: def.max || 6000, label, multiline: true }); if (def.required && !s) bad(`${label} is required`); return s; }
    case 'select': {
      if (v === undefined || v === null || v === '') return def.def;
      const found = def.options.find((o) => String(o) === String(v));
      if (found === undefined) bad(`${label} must be one of: ${def.options.join(', ')}`);
      return found;
    }
    case 'href': return R.href(v, { label, allowEmpty: !def.required }) || def.def || '';
    case 'media': return R.mediaUrl(v, { label, allowEmpty: !def.required });
    case 'embed': { const s = String(v ?? '').trim(); if (!s) { if (def.required) bad(`${label} is required`); return ''; } if (s.length > 1500) bad(`${label} is too long`); return s; }
    case 'int': return R.int(v, { min: def.min, max: def.max, def: def.def, label });
    case 'bool': return R.flag(v);
    case 'color': return R.color(v, def.def || '');
    case 'lines': return R.lines(v, { max: def.max, each: def.each, label });
    case 'list': {
      const arr = Array.isArray(v) ? v : [];
      if (arr.length > def.max) bad(`${label} can have up to ${def.max} items`);
      return arr.map((row) => {
        const out = {};
        for (const f of def.item) out[f.key] = cleanField(f, row?.[f.key]);
        return out;
      });
    }
    case 'ref': {
      if (def.ref === 'form') { const s = String(v ?? '').trim(); if (!/^[a-f0-9]{64}$/.test(s)) bad('Pick a form'); return s; }
      if (def.ref === 'widget') { const s = String(v ?? '').trim(); if (!/^[a-f0-9]{32}$/.test(s)) bad('Pick a chat widget'); return s; }
      if (def.ref === 'products') { const l = idList(v); if (!l.length) bad('Pick at least one product'); return l; }
      const s = String(v ?? '').trim(); if (!/^\d{1,15}$/.test(s)) bad(`Pick a ${def.ref}`); return s;
    }
    default: return undefined;
  }
}

const fileName = (v) => { const s = String(v ?? '').trim(); if (!/^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,78}$/.test(s)) bad('A file name uses letters, numbers, spaces and . _ ( ) -'); return s; };
export function cleanElement(raw, { inner = false } = {}) {
  if (!raw || typeof raw !== 'object') bad('An element is not valid');
  const type = String(raw.type || '');
  if (!ELEMENT_TYPES.includes(type)) bad(`"${type}" is not an element type`);
  if (inner && (type === 'row' || type === 'saved')) bad('Nested columns cannot hold another row or a saved section');
  const out = { id: validId(raw.id), type };
  for (const f of ELEMENTS[type].fields) out[f.key] = cleanField(f, raw[f.key]);
  if (type === 'row') {
    const cols = Array.isArray(raw.columns) ? raw.columns : [];
    if (!cols.length) bad('Nested columns need at least one column');
    if (cols.length > LIMITS.columns) bad(`Nested columns can have up to ${LIMITS.columns} columns`);
    out.columns = cols.map((c) => {
      const els = Array.isArray(c?.elements) ? c.elements : [];
      if (els.length > LIMITS.elements) bad(`A column can have up to ${LIMITS.elements} elements`);
      return { span: R.int(c?.span, { min: 1, max: 12, def: Math.max(1, Math.floor(12 / cols.length)), label: 'Column width' }), elements: els.map((x) => cleanElement(x, { inner: true })) };
    });
  }
  if (type === 'qr') {
    if (QR_WEB_KINDS.includes(out.kind) && !out.url) bad('QR code needs an address');
    if (out.kind === 'vcard' && !out.name) bad('A contact QR code needs a name');
    if ((out.kind === 'call' || out.kind === 'sms') && !/^\+?[0-9().\-\s]{3,30}$/.test(out.phone)) bad('A call or text QR code needs a phone number');
    if (out.kind === 'email' && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(out.email)) bad('An email QR code needs an email address');
  }
  if (type === 'blog_list') {
    out.category = out.category ? R.slugOf(out.category, { max: 60, label: 'Category address' }) : '';
    out.author = out.author ? R.slugOf(out.author, { max: 60, label: 'Author address' }) : '';
  }
  if (type === 'video') {
    // A pasted embed code is read for its address only and stored as that address, never as markup.
    const emb = parseEmbed(out.url);
    const nope = 'Video must be a YouTube, Vimeo, Wistia or Loom address, or an .mp4/.webm file';
    if (emb) out.url = emb.type === 'wistia' ? `https://fast.wistia.net/embed/iframe/${emb.id}` : `https://www.loom.com/share/${emb.id}`;
    else {
      if (/^</.test(out.url)) bad('Only Wistia and Loom embed codes can be pasted');
      try { out.url = R.mediaUrl(out.url, { label: 'Video address', allowEmpty: false }); } catch { bad(nope); }
      if (!R.parseVideo(out.url)) bad(nope);
    }
  }
  if (type === 'button') {
    out.toggle_targets = String(out.toggle_targets).split(/[\s,]+/).filter((x) => /^[a-f0-9]{8}$/.test(x)).slice(0, 12).join(' ');
    if (out.action === 'toggle') { if (!out.toggle_targets) bad('Pick at least one element for the button to show or hide'); out.href = ''; out.download_name = ''; out.track = false; }
    else {
      if (!out.href) bad('Goes to is required');
      out.toggle_targets = '';
      if (out.action === 'download') {
        if (!/^(https:\/\/|\/(?!\/))/i.test(out.href)) bad('A download needs an https:// address or a path on this site');
        out.download_name = fileName(out.download_name);
        out.track = false;
      } else out.download_name = '';
    }
  }
  if (type === 'image') out.download_name = out.link && out.download_name ? fileName(out.download_name) : '';
  if (type === 'richtext' && !out.text.trim()) bad('Text is required');
  if (type === 'slider' && !out.images.length) bad('Add at least one picture');
  if (type === 'testimonial' && !out.items.length) bad('Add at least one testimonial');
  if (type === 'social') { if (!out.items.length) bad('Add at least one profile'); for (const i of out.items) if (!/^https:\/\//.test(i.url)) bad('A social profile address must start with https://'); }
  if (type === 'pricing' && !out.plans.length) bad('Add at least one plan');
  if (type === 'gallery' && !out.images.length) bad('Add at least one photo');
  if (type === 'heading' && out.anchor) out.anchor = R.slugOf(out.anchor, { label: 'Anchor' });
  out.hide_mobile = R.flag(raw.hide_mobile); out.hide_desktop = R.flag(raw.hide_desktop);
  if (out.hide_mobile && out.hide_desktop) bad('An element hidden on both phones and computers would never show');
  Object.assign(out, cleanCommon(raw));
  return out;
}

export function cleanSection(raw) {
  if (!raw || typeof raw !== 'object') bad('A section is not valid');
  const cols = Array.isArray(raw.columns) ? raw.columns : [];
  if (!cols.length) bad('A section needs at least one column');
  if (cols.length > LIMITS.columns) bad(`A section can have up to ${LIMITS.columns} columns`);
  const sec = {
    id: validId(raw.id),
    anchor: raw.anchor ? R.slugOf(raw.anchor, { label: 'Section anchor' }) : '',
    bg: R.color(raw.bg, ''), text_color: R.color(raw.text_color, ''),
    bg_image: R.mediaUrl(raw.bg_image, { label: 'Background image' }),
    pad: R.pick(raw.pad, ['none', 'small', 'medium', 'large'], 'medium', 'Padding'),
    width: R.pick(raw.width, ['narrow', 'normal', 'wide', 'full'], 'normal', 'Width'),
    width_px: R.int(raw.width_px, { min: 0, max: 1600, def: 0, label: 'Custom width' }),
    min_height: R.int(raw.min_height, { min: 0, max: 1200, def: 0, label: 'Minimum height' }),
    align_y: R.pick(raw.align_y, ['top', 'center', 'bottom'], 'top', 'Vertical align'),
    stack_mobile: raw.stack_mobile === undefined ? true : R.flag(raw.stack_mobile),
    hide_mobile: R.flag(raw.hide_mobile), hide_desktop: R.flag(raw.hide_desktop),
    bg_video: bgVideo(raw.bg_video), bg_video_opacity: R.int(raw.bg_video_opacity, { min: 0, max: 100, def: 40, label: 'Video overlay' }),
    ...cleanCommon(raw),
    columns: cols.map((c) => {
      const els = Array.isArray(c?.elements) ? c.elements : [];
      if (els.length > LIMITS.elements) bad(`A column can have up to ${LIMITS.elements} elements`);
      return { span: R.int(c?.span, { min: 1, max: 12, def: Math.max(1, Math.floor(12 / cols.length)), label: 'Column width' }), max_width: R.int(c?.max_width, { min: 0, max: 1600, def: 0, label: 'Column maximum width' }), elements: els.map(cleanElement) };
    }),
  };
  if (sec.hide_mobile && sec.hide_desktop) bad('A section hidden on both phones and computers would never show');
  return sec;
}

const SEO_META_NAME = /^[a-z][a-z0-9:_.-]{0,40}$/i;
export function cleanSeo(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const meta = (Array.isArray(s.meta_tags) ? s.meta_tags : []).slice(0, 12).map((m) => {
    const key = String(m?.name ?? '').trim();
    if (!SEO_META_NAME.test(key)) bad('A custom meta tag name uses letters, numbers, : . _ -');
    if (/^(refresh|set-cookie|content-security-policy)$/i.test(key)) bad(`"${key}" cannot be set as a meta tag`);
    return { name: key, content: R.text(m?.content, { max: 300, label: 'Meta tag content' }) };
  });
  return {
    title: R.text(s.title, { max: 120, label: 'SEO title' }), description: R.text(s.description, { max: 320, label: 'SEO description' }),
    canonical: R.href(s.canonical, { label: 'Canonical address', shortcuts: false, httpsOnly: true }),
    noindex: R.flag(s.noindex), og_image: R.mediaUrl(s.og_image, { label: 'Share image' }), meta_tags: meta, schema: cleanSchema(s.schema),
  };
}

export function cleanPopup(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const sections = (Array.isArray(p.sections) ? p.sections : []).slice(0, 3).map((s) => cleanSection(s));
  const enabled = R.flag(p.enabled) && sections.length > 0;
  return { enabled, trigger: R.pick(p.trigger, ['load', 'delay', 'exit'], 'delay', 'Popup trigger'), delay_s: R.int(p.delay_s, { min: 0, max: 120, def: 5, label: 'Popup delay' }), once: p.once === undefined ? true : R.flag(p.once), sections };
}

export function cleanContent(raw, { canCode = false } = {}) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const sections = Array.isArray(c.sections) ? c.sections : [];
  if (sections.length > LIMITS.sections) bad(`A page can have up to ${LIMITS.sections} sections`);
  const out = {
    sections: sections.map((s) => cleanSection(s)),
    popup: cleanPopup(c.popup),
    seo: cleanSeo(c.seo),
    css: R.cleanCss(c.css),
    head_code: '',
  };
  if (c.head_code) {
    if (!canCode) bad('Only an owner or admin can add tracking code', 403);
    out.head_code = R.text(c.head_code, { max: 20000, label: 'Tracking code', multiline: true });
  }
  // A show or hide button can only point at an element that is on this page; ids that are not are dropped, and a button left with none is refused.
  const all = [...out.sections, ...out.popup.sections];
  const ids = new Set(all.map((x) => x.id)); walkElements(all, (e) => ids.add(e.id));
  walkElements(all, (e) => {
    if (e.type !== 'button' || e.action !== 'toggle') return;
    e.toggle_targets = e.toggle_targets.split(' ').filter((x) => ids.has(x)).join(' ');
    if (!e.toggle_targets) bad('A show or hide button points at an element that is not on this page');
  });
  if (JSON.stringify(out).length > LIMITS.bytes) bad('This page is too large. Split it into two pages');
  return out;
}
export const emptyContent = () => cleanContent({ sections: [] });
export const parseContent = (s) => { try { const o = typeof s === 'string' ? JSON.parse(s) : s; return o && typeof o === 'object' ? o : { sections: [] }; } catch { return { sections: [] }; } };

// Every outside record a page points at, so the caller can check each belongs to this workspace before saving.
// Every element of a list of sections, including the elements inside a nested row (W5.4 D-A4-027). `fn(element, parentRow|null)`.
export function walkElements(sections, fn) {
  for (const s of sections || []) for (const c of s.columns || []) for (const e of c.elements || []) {
    fn(e, null);
    if (e.type === 'row') for (const ic of e.columns || []) for (const ie of ic.elements || []) fn(ie, e);
  }
}

export function collectRefs(content) {
  const refs = { forms: new Set(), timers: new Set(), products: new Set(), saved: new Set(), webinars: new Set(), widgets: new Set() };
  const walk = (sections) => {
    walkElements(sections, (e) => {
      if (e.type === 'form') refs.forms.add(e.form_token);
      else if (e.type === 'countdown') refs.timers.add(String(e.timer_id));
      else if (e.type === 'product') refs.products.add(String(e.product_id));
      else if (e.type === 'order_form') for (const p of e.product_ids || []) refs.products.add(String(p));
      else if (e.type === 'saved') refs.saved.add(String(e.section_id));
      else if (e.type === 'webinar_register' || e.type === 'webinar_player') refs.webinars.add(String(e.webinar_id));
      else if (e.type === 'chat') refs.widgets.add(e.widget_token);
    });
  };
  walk(content.sections); walk(content.popup?.sections);
  return Object.fromEntries(Object.entries(refs).map(([k, v]) => [k, [...v]]));
}

// Heading outline advice (666): exactly one H1, and no level skipped on the way down.
export function headingOutline(content) {
  const levels = [];
  walkElements(content.sections, (e) => { if (e.type === 'heading') levels.push(Number(e.level) || 2); });
  const issues = [];
  const h1 = levels.filter((l) => l === 1).length;
  if (h1 === 0) issues.push('No H1 heading. Search engines expect one main heading per page.');
  if (h1 > 1) issues.push(`${h1} H1 headings. Use one H1 and make the others H2 or lower.`);
  for (let i = 1; i < levels.length; i++) if (levels[i] > levels[i - 1] + 1) { issues.push(`H${levels[i - 1]} is followed by H${levels[i]}. Do not skip a level.`); break; }
  return { levels, issues };
}

// ----------------------------------------------------------------------------------------------------------------
// Drawing
// ----------------------------------------------------------------------------------------------------------------
const hideCls = (o) => `${o.hide_mobile ? ' hm' : ''}${o.hide_desktop ? ' hd' : ''}`;
function inline(s) {
  const parts = String(s).split(/(\*\*[^*\n]{1,200}\*\*|\[[^\]\n]{1,100}\]\([^)\s]{1,500}\))/);
  return parts.map((p) => {
    let m;
    if ((m = /^\*\*([^*\n]+)\*\*$/.exec(p))) return `<strong>${esc(m[1])}</strong>`;
    if ((m = /^\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(p))) {
      let h = '';
      try { h = R.href(m[2], { shortcuts: false }); } catch { h = ''; }
      return h ? `<a href="${esc(h)}" rel="noopener nofollow"${/^https?:/i.test(h) ? ' target="_blank"' : ''}>${esc(m[1])}</a>` : esc(m[1]);
    }
    return esc(p);
  }).join('');
}
const paragraphs = (s) => String(s).split(/\n{2,}/).map((p) => `<p>${inline(p).replace(/\n/g, '<br>')}</p>`).join('');

// Where a link goes. next: and page:<slug> resolve inside this site.
export function resolveHref(h, ctx) {
  if (!h) return '#';
  if (h === 'next:') return ctx.nextUrl || '#';
  const m = /^page:(.+)$/.exec(h);
  if (m) return `${ctx.base || ''}/${m[1]}`;
  return h;
}
const a11yTarget = (h) => (/^https?:/i.test(h) ? ' target="_blank" rel="noopener nofollow"' : '');

function renderVideo(e, ctx) {
  const emb = parseEmbed(e.url);
  if (emb) return embedIframe(emb, e.title);
  const v = R.parseVideo(e.url);
  if (!v) return '';
  const title = esc(e.title || 'Video');
  if (v.type === 'youtube') return `<div class="rh-embed"><iframe src="https://www.youtube-nocookie.com/embed/${v.id}" title="${title}" loading="lazy" allow="accelerometer; encrypted-media; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
  if (v.type === 'vimeo') return `<div class="rh-embed"><iframe src="https://player.vimeo.com/video/${v.id}?dnt=1" title="${title}" loading="lazy" allow="fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
  return `<video class="rh-video" controls preload="metadata" playsinline data-rh-el="${esc(e.id)}" title="${title}"><source src="${esc(v.url)}" type="video/${v.ext === 'mov' ? 'quicktime' : v.ext}"></video>`;
}

function vcard(e) {
  const clean = (s) => String(s ?? '').replace(/[\r\n;,\\]/g, ' ').trim();
  const rows = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${clean(e.name)}`];
  if (e.org) rows.push(`ORG:${clean(e.org)}`);
  if (e.phone) rows.push(`TEL;TYPE=WORK,VOICE:${clean(e.phone)}`);
  if (e.email) rows.push(`EMAIL:${clean(e.email)}`);
  if (e.url) rows.push(`URL:${String(e.url).replace(/[\r\n]/g, '')}`);
  rows.push('END:VCARD');
  return rows.join('\r\n');
}
export const vcardText = vcard;

function renderElement(e, ctx) {
  const h = hideCls(e) + commonClasses(e);
  const q = ctx.query || {};
  const extra = { cls: h, style: commonStyle(e, ctx.fonts), attrs: commonAttrs(e) };
  const wrap = (inner, cls = '') => (inner ? `<div class="el el-${e.type}${cls}${h}" data-el="${esc(e.id)}"${extra.style ? ` style="${esc(extra.style)}"` : ''}${extra.attrs ? ` ${extra.attrs}` : ''}>${inner}</div>` : '');
  switch (e.type) {
    case 'heading': {
      const lvl = Math.min(6, Math.max(1, Number(e.level) || 2));
      return wrap(`<h${lvl} class="ta-${esc(e.align)}"${e.anchor ? ` id="${esc(e.anchor)}"` : ''}>${fillHtml(esc(e.text), q)}</h${lvl}>`);
    }
    case 'text': return wrap(`<div class="ta-${esc(e.align)}">${fillHtml(paragraphs(e.text), q)}</div>`);
    case 'image': {
      const img = `<img src="${esc(e.src)}" alt="${esc(e.alt)}" loading="lazy"${e.width ? ` style="max-width:${Number(e.width)}px"` : ''}>`;
      const link = e.link ? fillHref(resolveHref(e.link, ctx), q) : '';
      return wrap(link ? `<a href="${esc(link)}"${e.download_name ? ` download="${esc(e.download_name)}"` : a11yTarget(link)}>${img}</a>` : img);
    }
    case 'button': {
      if (e.action === 'toggle') return wrap(`<a class="btn btn-${esc(e.style)}" href="#" role="button" data-toggle="${esc(e.toggle_targets)}" data-mode="${esc(e.toggle_mode || 'toggle')}">${fillHtml(esc(e.label), q)}</a>`, ` ta-${esc(e.align)}`);
      if (e.action === 'download') { const to = fillHref(resolveHref(e.href, ctx), q); return wrap(`<a class="btn btn-${esc(e.style)}" href="${esc(to)}" download="${esc(e.download_name)}">${fillHtml(esc(e.label), q)}</a>`, ` ta-${esc(e.align)}`); }
      const target = e.track && ctx.track ? `${ctx.base || ''}/_go/${ctx.track.pageId}/${esc(e.id)}${ctx.track.variant && ctx.track.variant !== 'A' ? `?v=${esc(ctx.track.variant)}` : ''}` : fillHref(resolveHref(e.href, ctx), q);
      return wrap(`<a class="btn btn-${esc(e.style)}" href="${esc(target)}"${e.track ? '' : a11yTarget(target)}>${fillHtml(esc(e.label), q)}</a>`, ` ta-${esc(e.align)}`);
    }
    case 'divider': return wrap('<hr>');
    case 'spacer': return `<div class="el el-spacer${h}" style="height:${Number(e.height) || 32}px" aria-hidden="true"></div>`;
    case 'video': return wrap(renderVideo(e, ctx));
    case 'form': {
      if (!ctx.forms?.has(e.form_token)) return '';
      const title = esc(ctx.forms.get(e.form_token)?.title || 'Form');
      const src = `${esc(ctx.appOrigin || '')}/f/${esc(e.form_token)}?embed=1${ctx.track ? `&amp;rhs=${esc(ctx.track.siteId)}.${esc(ctx.track.pageId)}.${esc(ctx.track.variant || 'A')}` : ''}`;
      return wrap(`<iframe src="${src}" title="${title}" width="100%" height="${Number(e.height) || 640}" style="border:0;max-width:640px" sandbox="allow-forms allow-scripts allow-same-origin allow-popups" loading="lazy"></iframe>`);
    }
    case 'gallery': {
      const cells = e.images.map((i) => `<figure><img src="${esc(i.src)}" alt="${esc(i.alt)}" loading="lazy">${i.caption ? `<figcaption>${esc(i.caption)}</figcaption>` : ''}</figure>`).join('');
      return wrap(`<div class="gallery g${Number(e.columns) || 3}">${cells}</div>`);
    }
    case 'pricing': {
      const plans = e.plans.map((p) => {
        const cta = p.cta_label && p.cta_href ? `<a class="btn ${p.highlight ? 'btn-solid' : 'btn-outline'}" href="${esc(resolveHref(p.cta_href, ctx))}">${esc(p.cta_label)}</a>` : '';
        return `<div class="plan${p.highlight ? ' hl' : ''}"><h3>${esc(p.name)}</h3>${p.price ? `<p class="price">${esc(p.price)}${p.period ? ` <span>${esc(p.period)}</span>` : ''}</p>` : ''}${p.features.length ? `<ul>${p.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}${cta}</div>`;
      }).join('');
      return wrap(`<div class="plans p${Math.min(4, e.plans.length)}">${plans}</div>`);
    }
    case 'rating': {
      const stars = [1, 2, 3, 4, 5].map((n) => `<button type="button" class="star" data-v="${n}" aria-label="${n} of 5">&#9733;</button>`).join('');
      return wrap(`<p class="rating-q">${esc(e.question)}</p><div class="stars" role="group" aria-label="${esc(e.question)}" data-thanks="${esc(e.thanks)}">${stars}</div><p class="rating-thanks" hidden></p>`);
    }
    case 'countdown': {
      const t = ctx.timers?.get(String(e.timer_id));
      if (!t) return '';
      const left = Math.max(0, t.deadline - (ctx.now ?? Date.now()));
      const parts = clockParts(left);
      const redirect = t.redirect ? esc(resolveHref(t.redirect, ctx)) : '';
      return wrap(`${e.label ? `<p class="cd-label">${esc(e.label)}</p>` : ''}<div class="cd" data-deadline="${new Date(t.deadline).toISOString()}" data-ended="${esc(e.ended)}"${redirect ? ` data-redirect="${redirect}"` : ''} role="timer"><span><b>${parts.d}</b>days</span><span><b>${parts.h}</b>hours</span><span><b>${parts.m}</b>minutes</span><span><b>${parts.s}</b>seconds</span></div>`);
    }
    case 'qr': {
      let payload; let title;
      if (e.kind === 'vcard') { payload = vcard(e); title = `Contact card for ${e.name}`; }
      else if (e.kind === 'call') { payload = `tel:${String(e.phone).replace(/[^0-9+]/g, '')}`; title = `Call ${e.phone}`; }
      else if (e.kind === 'sms') { payload = `sms:${String(e.phone).replace(/[^0-9+]/g, '')}${e.message ? `?body=${encodeURIComponent(e.message)}` : ''}`; title = `Text ${e.phone}`; }
      else if (e.kind === 'email') { payload = `mailto:${e.email}${e.message ? `?subject=${encodeURIComponent(e.message)}` : ''}`; title = `Email ${e.email}`; }
      else {
        const target = resolveHref(e.url, ctx);
        payload = e.track && ctx.track && ctx.origin !== undefined ? `${ctx.origin}${ctx.base || ''}/_q/${ctx.track.pageId}/${e.id}` : target;
        title = `QR code for ${e.url}`;
      }
      if (!/^https?:|^BEGIN:VCARD|^\/|^tel:|^sms:|^mailto:/.test(payload)) return '';
      let svg = '';
      try { svg = qrSvg(payload.startsWith('/') ? `${ctx.origin || ''}${payload}` : payload, { scale: 4, border: 2, title }); } catch { return ''; }
      return wrap(`<div class="qr" style="width:${Number(e.size) || 180}px">${svg}</div>${e.caption ? `<p class="qr-cap">${esc(e.caption)}</p>` : ''}`);
    }
    case 'row': {
      const cols = (e.columns || []).map((c) => `<div class="col" style="flex:${Number(c.span) || 1} 1 0">${(c.elements || []).map((x) => renderElement(x, ctx)).join('')}</div>`).join('');
      return cols ? `<div class="el el-row${h}" data-el="${esc(e.id)}"${extra.style ? ` style="${esc(extra.style)}"` : ''}${extra.attrs ? ` ${extra.attrs}` : ''}><div class="row inner">${cols}</div></div>` : '';
    }
    case 'instagram_feed': {
      const media = (ctx.igMedia || []).slice(0, Number(e.count) || 6);
      if (!media.length) return '';
      return wrap(`<ul class="igfeed ig${Number(e.columns) || 3}">${media.map((m) => `<li><a href="${esc(m.permalink)}" target="_blank" rel="noopener nofollow"><img src="${esc(m.image)}" alt="${esc(m.alt || 'Instagram picture')}" loading="lazy"></a>${e.show_caption && m.caption ? `<p>${esc(m.caption)}</p>` : ''}</li>`).join('')}</ul>`);
    }
    case 'google_reviews': {
      // RX-w7-06: only Google reviews already stored for this project and switched on by the owner. Nothing is drawn for a visitor when there are none.
      const list = (ctx.googleReviews || []).slice(0, Number(e.count) || 3);
      if (!list.length) return ctx.preview ? wrap('<p class="rh-note">No Google review is chosen yet. In Reputation, turn on Show in widget for the 4 and 5 star Google reviews you want here. Visitors see nothing until you do.</p>') : '';
      return wrap(`${e.heading ? `<h3>${esc(e.heading)}</h3>` : ''}<div class="greviews">${list.map((r) => `<figure class="greview"><div class="gstars" role="img" aria-label="${Number(r.rating)} out of 5">${'★'.repeat(Number(r.rating))}</div><p>${esc(r.body)}</p>${e.show_names && r.author ? `<figcaption class="who">${esc(r.author)}</figcaption>` : ''}</figure>`).join('')}</div><p class="gsource">Reviews from Google</p>`);
    }
    case 'photo_showcase': {
      // RX-w7-06: only photos the owner picked one by one on a published showcase link. No caption, name or address.
      const list = (ctx.showcasePhotos || []).slice(0, Number(e.count) || 6);
      if (!list.length) return ctx.preview ? wrap('<p class="rh-note">No project photo is chosen yet. Publish a showcase and pick its photos one by one. Visitors see nothing until you do.</p>') : '';
      return wrap(`${e.heading ? `<h3>${esc(e.heading)}</h3>` : ''}<ul class="pshow">${list.map((p) => `<li><img src="${esc(p.src)}" alt="${esc(p.alt || 'Project photo')}" loading="lazy"></li>`).join('')}</ul>`);
    }
    case 'product': {
      const p = ctx.products?.get(String(e.product_id));
      if (!p) return '';
      const img = p.image_url ? `<img src="${esc(p.image_url)}" alt="${esc(p.name)}" loading="lazy">` : '';
      const variants = (p.variants || []).length > 1 ? `<label>Option <select name="variant_id">${p.variants.map((v) => `<option value="${esc(v.id)}"${v.sold_out ? ' disabled' : ''}>${esc(v.name)} (${esc(centsText(v.price_cents))})${v.sold_out ? ' sold out' : ''}</option>`).join('')}</select></label>` : `<input type="hidden" name="variant_id" value="${esc(p.variants?.[0]?.id ?? '')}">`;
      const price = p.variants?.length ? centsText(Math.min(...p.variants.map((v) => v.price_cents))) : centsText(p.price_cents);
      const ready = ctx.storeOn !== false;
      const stars = p.review_count ? `<p class="stars" aria-label="${esc(ratingText(p.rating, p.review_count))}">${esc(ratingText(p.rating, p.review_count))}</p>` : ''; // W6.5 D-A4-040 (flag CRM_STORE_REVIEWS)
      return wrap(`<div class="prod">${img}<h3>${esc(p.name)}</h3>${stars}<p class="price">${esc(price)}</p>${e.show_description && p.description ? `<p>${esc(p.description)}</p>` : ''}${ready ? `<form method="post" action="${esc(ctx.base || '')}/_cart/add">${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}<input type="hidden" name="product_id" value="${esc(p.id)}">${variants}<input type="hidden" name="qty" value="1"><button class="btn btn-solid" type="submit">${esc(e.button_label)}</button></form>` : ''}</div>`);
    }
    case 'order_form': {
      const items = (e.product_ids || []).map((id) => ctx.products?.get(String(id))).filter(Boolean);
      if (!items.length) return '';
      const opts = items.flatMap((p) => (p.variants?.length ? p.variants : [{ id: '', name: '', price_cents: p.price_cents }]).map((v) => ({ value: `${p.id}:${v.id}`, label: `${p.name}${v.name && v.name !== p.name ? ` - ${v.name}` : ''} (${centsText(v.price_cents)})`, sold: v.sold_out })));
      const two = Number(e.steps) === 2;
      const addr = e.ask_address ? `<label>Street address<input name="addr1" maxlength="120" autocomplete="address-line1"></label><label>City<input name="city" maxlength="80" autocomplete="address-level2"></label><label>State<input name="region" maxlength="40" autocomplete="address-level1"></label><label>ZIP code<input name="postal" maxlength="12" autocomplete="postal-code"></label>` : '';
      return wrap(`<form class="order" method="post" action="${esc(ctx.base || '')}/_order" data-steps="${two ? 2 : 1}" data-page="${esc(ctx.track?.pageId ?? '')}">
${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}<input type="hidden" name="page_id" value="${esc(ctx.track?.pageId ?? '')}"><input type="hidden" name="thanks_to" value="${esc(e.thanks_to || 'next:')}"><input type="hidden" name="variant" value="${esc(ctx.track?.variant || 'A')}">
<div class="step s1"><label>Name<input name="name" required maxlength="120" autocomplete="name"></label><label>Email<input name="email" type="email" required maxlength="200" autocomplete="email"></label><label>Phone<input name="phone" maxlength="40" autocomplete="tel"></label>${two ? '<button type="button" class="btn btn-solid next">Continue</button>' : ''}</div>
<div class="step s2"><label>What would you like<select name="item" required>${opts.map((o) => `<option value="${esc(o.value)}"${o.sold ? ' disabled' : ''}>${esc(o.label)}${o.sold ? ' (sold out)' : ''}</option>`).join('')}</select></label><label>Quantity<input name="qty" type="number" min="1" max="20" value="1"></label>${addr}<div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div><button class="btn btn-solid" type="submit">${esc(e.button_label)}</button></div></form>`);
    }
    case 'chat': {
      if (!ctx.widgets?.has(e.widget_token)) return '';
      return wrap(`<div class="rh-chat-inline" data-rh-chat-inline style="min-height:${Number(e.height) || 420}px"></div><script async src="${esc(ctx.appOrigin || '')}/wc/${esc(e.widget_token)}/widget.js?inline=1" nonce="${esc(ctx.nonce || '')}"></script>`);
    }
    case 'webinar_register': {
      const w = ctx.webinars?.get(String(e.webinar_id));
      if (!w) return '';
      const sessions = (w.upcoming || []).slice(0, 8);
      const opts = sessions.length ? `<label>Pick a time<select name="session">${sessions.map((s) => `<option value="${esc(s.at)}">${esc(s.label)}</option>`).join('')}</select></label>` : (w.kind === 'live' ? '<p>No time is scheduled yet.</p>' : '');
      return wrap(`<form class="order" method="post" action="${esc(ctx.base || '')}/_webinar/register"><h3>${esc(w.title)}</h3>${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}<input type="hidden" name="webinar_id" value="${esc(w.id)}"><input type="hidden" name="page_id" value="${esc(ctx.track?.pageId ?? '')}">${opts}<label>Name<input name="name" required maxlength="120" autocomplete="name"></label><label>Email<input name="email" type="email" required maxlength="200" autocomplete="email"></label><div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div><button class="btn btn-solid" type="submit">${esc(e.button_label)}</button></form>`);
    }
    case 'webinar_player': {
      const w = ctx.webinars?.get(String(e.webinar_id));
      if (!w) return '';
      if (w.state === 'none') return wrap(`<h3>${esc(w.title)}</h3><p>Open the link you were given when you signed up to watch.</p>`);
      if (w.state === 'before') return wrap(`<h3>${esc(w.title)}</h3><p>Starts soon. This page opens the video at the start time.</p><div class="cd" data-deadline="${esc(w.starts_at)}" data-ended="Starting now. Reload this page." role="timer"><span><b>0</b>days</span><span><b>0</b>hours</span><span><b>0</b>minutes</span><span><b>0</b>seconds</span></div>`);
      if (!w.video_url) return wrap(`<h3>${esc(w.title)}</h3><p>This webinar has ended.</p>`);
      return wrap(`<h3>${esc(w.title)}${w.replay ? ' (replay)' : ''}</h3>${renderVideo({ ...e, url: w.video_url, title: w.title, id: `w${w.id}` }, ctx)}<span data-rh-webinar="${esc(w.id)}" hidden></span>`);
    }
    case 'blog_list': {
      const posts = ((ctx.postsBy && ctx.postsBy.get(`${e.category || ''}|${e.author || ''}`)) || ctx.posts || []).slice(0, Number(e.count) || 6);
      if (!posts.length) return wrap('<p class="muted">No posts yet.</p>');
      const ordered = e.featured_first ? [...posts.filter((p) => p.featured), ...posts.filter((p) => !p.featured)] : posts;
      return wrap(`<ul class="posts">${ordered.map((p) => `<li><a href="${esc(ctx.base || '')}/blog/${esc(p.slug)}">${esc(p.title)}</a>${p.date ? ` <time>${esc(p.date)}</time>` : ''}${e.show_excerpt && p.excerpt ? `<p>${esc(p.excerpt)}</p>` : ''}</li>`).join('')}</ul>`);
    }
    // Server-made pages only (blog, cart, webinar room): never accepted from stored content, because cleanElement refuses this type.
    case 'raw': return e.html ? `<div class="el el-raw">${e.html}</div>` : '';
    case 'saved': {
      const s = ctx.saved?.get(String(e.section_id));
      if (!s || ctx.depth > 0) return '';
      return (s.sections || []).map((sec) => renderSection(sec, { ...ctx, depth: 1 })).join('');
    }
    default: return renderW53Element(e, ctx, { inline, extra, resolve: (hh) => fillHref(resolveHref(hh, ctx), q) }) ?? '';
  }
}

export const centsText = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function clockParts(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return { d: Math.floor(t / 86400), h: Math.floor((t % 86400) / 3600), m: Math.floor((t % 3600) / 60), s: t % 60 };
}

export function renderSection(s, ctx) {
  const width = s.width_px ? `${Number(s.width_px)}px` : { narrow: '640px', normal: '960px', wide: '1200px', full: '100%' }[s.width] || '960px';
  const style = [
    s.bg ? `background-color:${s.bg}` : '', s.text_color ? `color:${s.text_color}` : '',
    s.bg_image ? `background-image:url('${s.bg_image.replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29'))}');background-size:cover;background-position:center` : '',
    s.min_height ? `min-height:${Number(s.min_height)}px` : '',
    commonStyle(s, ctx.fonts),
  ].filter(Boolean).join(';');
  const vid = s.bg_video ? `<video autoplay muted loop playsinline preload="metadata" aria-hidden="true" tabindex="-1"><source src="${esc(s.bg_video)}" type="video/${/\.webm(\?|$)/i.test(s.bg_video) ? 'webm' : 'mp4'}"></video><div class="sec-veil" style="background:${esc(s.bg || '#000')};opacity:${Number(s.bg_video_opacity ?? 40) / 100}"></div>` : '';
  const cols = s.columns.map((c) => {
    const inner = c.elements.map((e) => renderElement(e, ctx)).join('');
    return `<div class="col" style="flex:${Number(c.span) || 1} 1 0${c.max_width ? `;max-width:${Number(c.max_width)}px` : ''}">${inner}</div>`;
  }).join('');
  return `<section class="sec pad-${esc(s.pad)} ay-${esc(s.align_y)}${s.stack_mobile ? ' stack' : ''}${s.bg_video ? ' sec-video' : ''}${hideCls(s)}${commonClasses(s)}"${s.anchor ? ` id="${esc(s.anchor)}"` : ''}${style ? ` style="${esc(style)}"` : ''}${commonAttrs(s) ? ` ${commonAttrs(s)}` : ''} data-sec="${esc(s.id)}">${vid}<div class="wrap" style="max-width:${width}"><div class="row">${cols}</div></div></section>`;
}

function renderNav(nav, ctx) {
  if (!Array.isArray(nav) || !nav.length) return '';
  const link = (n) => `<a href="${esc(resolveHref(n.href || '', ctx))}">${esc(n.label)}</a>`;
  const items = nav.map((n) => {
    if (n.mega?.columns?.length) {
      const cols = n.mega.columns.map((c) => `<div class="mcol"><strong>${esc(c.title)}</strong>${(c.links || []).map(link).join('')}</div>`).join('');
      return `<li class="has-sub">${n.href ? link(n) : `<span tabindex="0">${esc(n.label)}</span>`}<div class="sub mega">${cols}</div></li>`;
    }
    if (n.children?.length) return `<li class="has-sub">${n.href ? link(n) : `<span tabindex="0">${esc(n.label)}</span>`}<div class="sub">${n.children.map(link).join('')}</div></li>`;
    return `<li>${link(n)}</li>`;
  }).join('');
  return `<nav class="site-nav" aria-label="Main"><span class="brand">${esc(ctx.siteName || '')}</span><ul>${items}</ul></nav>`;
}

export function cleanNav(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  if (arr.length > 8) bad('The menu can have up to 8 top-level items');
  const link = (n) => ({ label: R.text(n?.label, { max: 40, min: 1, label: 'Menu label' }), href: R.href(n?.href, { label: 'Menu link' }) });
  return arr.map((n) => {
    const top = link({ label: n?.label, href: n?.href });
    const out = { ...top };
    if (Array.isArray(n?.children) && n.children.length) {
      if (n.children.length > 10) bad('A menu item can have up to 10 sub-links');
      out.children = n.children.map(link);
      for (const c of out.children) if (!c.href) bad('Every sub-link needs an address');
    }
    if (n?.mega && Array.isArray(n.mega.columns) && n.mega.columns.length) {
      if (n.mega.columns.length > 4) bad('A mega menu can have up to 4 columns');
      out.mega = { columns: n.mega.columns.map((c) => ({ title: R.text(c?.title, { max: 40, min: 1, label: 'Column title' }), links: (Array.isArray(c?.links) ? c.links : []).slice(0, 6).map(link) })) };
    }
    if (!out.href && !out.children && !out.mega) bad('A menu item needs an address or sub-links');
    return out;
  });
}

const BASE_CSS = `*{box-sizing:border-box}.post-grid{display:grid;gap:20px;grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}.post-card img{max-width:100%;height:auto;border-radius:var(--radius)}.post-card.hero h2{font-size:1.8em}.catnav{display:flex;flex-wrap:wrap;gap:8px 16px;margin:12px 0}.catnav a[aria-current=page]{font-weight:700;text-decoration:none}.blog-search,.sub-box,.cmt-form{margin:20px 0}.blog-search input,.sub-box input,.cmt-form input,.cmt-form textarea{display:block;width:100%;max-width:480px;padding:8px;font:inherit;border:1px solid #8886;border-radius:var(--radius);margin:4px 0 10px}.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}.toc{border:1px solid #8885;border-radius:var(--radius);padding:12px 16px;margin:16px 0}.toc ol{margin:6px 0 0;padding-left:20px}.toc .l3{margin-left:16px;list-style:circle}.cmts{list-style:none;padding:0}.cmts.replies{margin-left:24px}.cmt{border-top:1px solid #8883;padding:10px 0}.cmt-by{margin:0 0 4px}.author-box{display:flex;gap:16px;align-items:center;border-top:1px solid #8883;margin-top:28px;padding-top:16px}.author-box img{border-radius:50%;object-fit:cover}.author-box h2{margin:0 0 4px;font-size:1.1em}html{scroll-behavior:smooth}body{margin:0;font-family:var(--font);color:var(--text);background:var(--bg);line-height:1.55}
img,video,iframe{max-width:100%}a{color:var(--primary)}h1,h2,h3,h4,h5,h6{line-height:1.2;margin:0 0 .5em}p{margin:0 0 1em}
.sec{width:100%}.pad-none{padding:0}.pad-small{padding:16px 0}.pad-medium{padding:40px 0}.pad-large{padding:72px 0}.wrap{margin:0 auto;padding:0 20px}
.sec{display:flex;flex-direction:column;justify-content:flex-start}.ay-center{justify-content:center}.ay-bottom{justify-content:flex-end}.row{display:flex;gap:24px}.row.inner{gap:16px}.igfeed{list-style:none;margin:0;padding:0;display:grid;gap:8px;grid-template-columns:repeat(3,1fr)}.igfeed.ig2{grid-template-columns:repeat(2,1fr)}.igfeed.ig4{grid-template-columns:repeat(4,1fr)}.igfeed.ig6{grid-template-columns:repeat(6,1fr)}.igfeed img{width:100%;aspect-ratio:1/1;object-fit:cover;display:block;border-radius:var(--radius)}.igfeed p{font-size:.85em;margin:4px 0 0}.col{min-width:0}
.ta-center{text-align:center}.ta-right{text-align:right}.el{margin-bottom:16px}.el-button.ta-center{text-align:center}.el-button.ta-right{text-align:right}
.btn{display:inline-block;padding:12px 22px;border-radius:var(--radius);text-decoration:none;font-weight:600;border:2px solid var(--primary);cursor:pointer;font:inherit;font-weight:600}
.btn-solid{background:var(--primary);color:#fff}.btn-outline{background:transparent;color:var(--primary)}
hr{border:0;border-top:1px solid #0002}.rh-embed{position:relative;padding-bottom:56.25%;height:0}.rh-embed iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
.gallery{display:grid;gap:12px}.gallery.g2{grid-template-columns:repeat(2,1fr)}.gallery.g3{grid-template-columns:repeat(3,1fr)}.gallery.g4{grid-template-columns:repeat(4,1fr)}.gallery figure{margin:0}.gallery img{width:100%;height:auto;display:block;border-radius:var(--radius)}.gallery figcaption{font-size:.9em;opacity:.8}
.plans{display:grid;gap:16px}.plans.p1{grid-template-columns:1fr}.plans.p2{grid-template-columns:repeat(2,1fr)}.plans.p3{grid-template-columns:repeat(3,1fr)}.plans.p4{grid-template-columns:repeat(4,1fr)}
.plan{border:1px solid #0003;border-radius:var(--radius);padding:20px}.plan.hl{border:2px solid var(--primary)}.plan .price{font-size:1.6em;font-weight:700}.plan .price span{font-size:.5em;font-weight:400}.plan ul{padding-left:18px}
.stars{display:flex;gap:4px}.star{background:none;border:0;font-size:2rem;color:#bbb;cursor:pointer;padding:0 2px}.star.on,.star:hover{color:#e0a800}
.cd{display:flex;gap:12px}.cd span{display:flex;flex-direction:column;align-items:center;min-width:64px;padding:10px;border:1px solid #0003;border-radius:var(--radius);font-size:.75rem;text-transform:uppercase}.cd b{font-size:1.8rem}.cd.done{display:block}
.qr svg{width:100%;height:auto;background:#fff}.qr-cap{font-size:.9em}.prod{border:1px solid #0003;border-radius:var(--radius);padding:16px;max-width:360px}.prod img{width:100%;height:auto;border-radius:var(--radius)}
.order{max-width:480px;display:grid;gap:12px}.order label{display:grid;gap:4px;font-weight:600}.order input,.order select{font:inherit;padding:10px;border:1px solid #0005;border-radius:6px}.hp{position:absolute;left:-5000px;height:0;overflow:hidden}.order .step{display:grid;gap:12px}.order.js .s2{display:none}.order.js.second .s1{display:none}.order.js.second .s2{display:grid}
.posts{padding-left:18px}.muted{opacity:.7}.site-nav{display:flex;align-items:center;gap:24px;padding:12px 20px;border-bottom:1px solid #0002;flex-wrap:wrap}.site-nav ul{display:flex;gap:18px;list-style:none;margin:0;padding:0;flex-wrap:wrap}.site-nav a{text-decoration:none;font-weight:600}.brand{font-weight:800}
.greviews{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(240px,1fr))}.greview{margin:0;border:1px solid #0003;border-radius:var(--radius);padding:16px}.greview .gstars{color:#b45309;letter-spacing:2px}.greview p{margin:6px 0 0}.greview .who{font-size:.85em;opacity:.75;margin-top:6px}.gsource{font-size:.85em;opacity:.75;margin:8px 0 0}
.pshow{list-style:none;margin:0;padding:0;display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(160px,1fr))}.pshow img{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;border-radius:var(--radius)}.rh-note{font-size:.85em;opacity:.7;border:1px dashed #0004;padding:10px;border-radius:var(--radius)}
.has-sub{position:relative}.has-sub .sub{display:none;position:absolute;top:100%;left:0;background:var(--bg);border:1px solid #0003;border-radius:8px;padding:10px;min-width:180px;z-index:20;flex-direction:column;gap:6px}.has-sub:hover .sub,.has-sub:focus-within .sub{display:flex}.sub.mega{flex-direction:row;gap:24px;min-width:420px}.mcol{display:flex;flex-direction:column;gap:6px}
.site-foot{padding:24px 20px;text-align:center;font-size:.9em;opacity:.8}
.rh-pop{position:fixed;inset:0;background:#0008;display:none;align-items:center;justify-content:center;z-index:1000;padding:16px}.rh-pop.open{display:flex}.rh-pop .box{background:var(--bg);color:var(--text);max-width:560px;width:100%;max-height:90vh;overflow:auto;border-radius:12px;position:relative}.rh-pop .x{position:absolute;right:10px;top:6px;background:none;border:0;font-size:1.6rem;cursor:pointer;color:inherit}
@media(max-width:720px){.hm{display:none!important}.stack .row{flex-direction:column}.stack .col{flex:1 1 auto!important;max-width:100%!important}.gallery.g3,.gallery.g4,.plans.p3,.plans.p4{grid-template-columns:repeat(2,1fr)}.plans.p2{grid-template-columns:1fr}.pad-large{padding:40px 0}.pad-medium{padding:28px 0}.cd span{min-width:52px}.igfeed,.igfeed.ig4,.igfeed.ig6{grid-template-columns:repeat(2,1fr)}.site-nav ul{gap:10px}}
@media(min-width:721px){.hd{display:none!important}}`;

const PAGE_JS = `(function(){var B=window.__rh||{};function beacon(k,v,el){if(!B.e)return;try{var d=JSON.stringify({k:k,v:v,p:B.p,po:B.po,el:el,vr:B.v});if(navigator.sendBeacon){navigator.sendBeacon(B.e,new Blob([d],{type:'application/json'}))}else{fetch(B.e,{method:'POST',headers:{'Content-Type':'application/json'},body:d,keepalive:true})}}catch(e){}}
document.querySelectorAll('.stars').forEach(function(s){s.addEventListener('click',function(ev){var b=ev.target.closest('.star');if(!b)return;var v=+b.getAttribute('data-v');s.querySelectorAll('.star').forEach(function(x){x.classList.toggle('on',+x.getAttribute('data-v')<=v)});var t=s.parentNode.querySelector('.rating-thanks');if(t){t.textContent=s.getAttribute('data-thanks')||'';t.hidden=false}beacon('rating',v,s.parentNode.getAttribute('data-el'))})});
document.querySelectorAll('.cd').forEach(function(c){var d=Date.parse(c.getAttribute('data-deadline'));function tick(){var t=Math.max(0,Math.floor((d-Date.now())/1000));if(t<=0){var r=c.getAttribute('data-redirect');if(r){location.replace(r);return}c.classList.add('done');c.textContent=c.getAttribute('data-ended')||'';return}var n=c.querySelectorAll('b');n[0].textContent=Math.floor(t/86400);n[1].textContent=Math.floor(t%86400/3600);n[2].textContent=Math.floor(t%3600/60);n[3].textContent=t%60;setTimeout(tick,1000)}tick()});
document.querySelectorAll('form.order[data-steps="2"]').forEach(function(f){f.classList.add('js');var n=f.querySelector('.next');if(n)n.addEventListener('click',function(){var a=f.querySelector('[name=name]'),e=f.querySelector('[name=email]');if(!a.reportValidity()||!e.reportValidity())return;var fd=new URLSearchParams({name:a.value,email:e.value,phone:(f.querySelector('[name=phone]')||{}).value||'',page_id:(f.querySelector('[name=page_id]')||{}).value||'',website:(f.querySelector('[name=website]')||{}).value||''});try{fetch(B.b+'/_partial',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:fd,keepalive:true})}catch(x){}f.classList.add('second')})});
document.querySelectorAll('video[data-rh-el]').forEach(function(v){var last=0;v.addEventListener('timeupdate',function(){var p=Math.floor(v.currentTime/5)*5;if(p>=last+30||(v.duration&&v.currentTime>=v.duration-1&&last!==-1)){last=v.currentTime>=v.duration-1?-1:p;beacon('video',Math.floor(v.currentTime),v.getAttribute('data-rh-el'))}})});
var pop=document.querySelector('.rh-pop');if(pop){var key='rhpop_'+B.p,seen=false;try{seen=localStorage.getItem(key)==='1'}catch(e){}var once=pop.getAttribute('data-once')==='1';function open(){if(pop.classList.contains('open')||(once&&seen))return;pop.classList.add('open');try{if(once)localStorage.setItem(key,'1')}catch(e){}beacon('popup',1)}pop.addEventListener('click',function(e){if(e.target===pop||e.target.classList.contains('x'))pop.classList.remove('open')});document.addEventListener('keydown',function(e){if(e.key==='Escape')pop.classList.remove('open')});var tr=pop.getAttribute('data-trigger');if(tr==='load')open();else if(tr==='delay')setTimeout(open,(+pop.getAttribute('data-delay')||5)*1000);else document.addEventListener('mouseout',function(e){if(!e.relatedTarget&&e.clientY<=0)open()})}
var t0=Date.now(),dwSent=false;function dw(){if(dwSent||!B.e||!(B.p||B.po))return;var s=Math.round((Date.now()-t0)/1000);if(s<1)return;dwSent=true;beacon('dwell',Math.min(s,3600),'')}document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')dw()});window.addEventListener('pagehide',dw);
var wb=document.querySelector('[data-rh-webinar]');if(wb&&B.w){var secs=0;setInterval(function(){if(document.visibilityState==='visible'){secs+=15;try{navigator.sendBeacon(B.w,new Blob([JSON.stringify({w:wb.getAttribute('data-rh-webinar'),s:secs,t:B.t||''})],{type:'application/json'}))}catch(e){}}},15000)}
})();`;

function metaTags(seo, pageUrl, siteSeo, title, desc) {
  const m = [];
  const t = esc(title);
  if (desc) m.push(`<meta name="description" content="${esc(desc)}">`);
  m.push(`<meta property="og:title" content="${t}">`, `<meta property="og:type" content="website">`);
  if (desc) m.push(`<meta property="og:description" content="${esc(desc)}">`);
  if (pageUrl) m.push(`<meta property="og:url" content="${esc(pageUrl)}">`);
  const image = seo.og_image || siteSeo?.og_image;
  if (image) m.push(`<meta property="og:image" content="${esc(image)}">`, `<meta name="twitter:card" content="summary_large_image">`);
  for (const x of [...(siteSeo?.meta_tags || []), ...(seo.meta_tags || [])]) {
    m.push(/^(og|article|fb|twitter):/i.test(x.name) || /^(og|article|fb):/.test(x.name) ? `<meta property="${esc(x.name)}" content="${esc(x.content)}">` : `<meta name="${esc(x.name)}" content="${esc(x.content)}">`);
  }
  return m.join('\n');
}

// Whole page. `site` = { name, settings }, `page` = { title }, `content` = cleaned page content.
export function renderPage({ site, page, content, ctx = {} }) {
  const settings = site.settings || {};
  const theme = settings.theme || {};
  const seo = content.seo || {};
  const siteSeo = settings.seo || {};
  const title = seo.title || page.title || site.name;
  const desc = seo.description || siteSeo.description || '';
  const nonce = ctx.nonce || '';
  const customFonts = new Set((settings.fonts || []).map((f) => f.name));
  const full = { ...ctx, siteName: site.name, depth: 0, nonce, fonts: { builtin: FONTS, custom: customFonts } };
  const cookie = settings.cookie || null;
  const showBanner = bannerApplies(cookie, ctx.country);
  const biz = settings.business || null;
  const lds = [];
  const auto = autoSchema(biz, canonicalOf(seo, ctx));
  if (auto) lds.push(auto);
  if (seo.schema) { try { const o = JSON.parse(seo.schema); lds.push(...(Array.isArray(o) ? o : [o])); } catch { /* a page whose stored schema no longer parses draws none */ } }
  const fontFaces = (settings.fonts || []).filter(() => ctx.fontUrl).map((f) => `@font-face{font-family:'${f.name}';src:url('${ctx.fontUrl(f)}') format('${f.ext === 'woff2' ? 'woff2' : f.ext === 'woff' ? 'woff' : f.ext === 'otf' ? 'opentype' : 'truetype'}');font-display:swap}`).join('');
  const robots = ctx.preview || seo.noindex || siteSeo.noindex ? '<meta name="robots" content="noindex,nofollow">' : '';
  const canonical = seo.canonical || ctx.canonicalUrl || '';
  const spacingPx = theme.spacing === 'compact' ? '12px' : theme.spacing === 'roomy' ? '28px' : '20px';
  const vars = `--primary:${theme.primary || '#1f6feb'};--accent:${theme.accent || theme.primary || '#1f6feb'};--bg:${theme.bg || '#ffffff'};--text:${theme.text || '#1a1a1a'};--font:${FONTS[theme.font] || FONTS.system};--radius:${theme.radius === 'sharp' ? '2px' : theme.radius === 'round' ? '24px' : '8px'};--space:${spacingPx};color-scheme:${theme.mode === 'dark' ? 'dark' : 'light'}`;
  const body = (content.sections || []).map((s) => renderSection(s, full)).join('\n');
  const pop = content.popup?.enabled ? `<div class="rh-pop" data-trigger="${esc(content.popup.trigger)}" data-delay="${Number(content.popup.delay_s) || 0}" data-once="${content.popup.once ? 1 : 0}" role="dialog" aria-modal="true"><div class="box"><button class="x" type="button" aria-label="Close">&times;</button>${content.popup.sections.map((s) => renderSection(s, { ...full, depth: 1 })).join('')}</div></div>` : '';
  const boot = jsonBoot({ e: ctx.eventUrl || '', p: ctx.track?.pageId ?? '', v: ctx.track?.variant || 'A', b: ctx.base || '', w: ctx.webinarBeacon || '', t: ctx.regToken || '', po: ctx.postId || '' });
  const css = [fontFaces, BASE_CSS, W53_CSS, settings.css || '', content.css || '', settings.live_css || ''].filter(Boolean).join('\n'); // live_css last on purpose: the SITE_LIVE_EDIT layer wins on equal specificity
  return `<!doctype html>
<html lang="${esc(settings.lang || 'en')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
${robots}${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ''}
${metaTags(seo, canonical, siteSeo, title, desc)}
${settings.favicon ? `<link rel="icon" href="${esc(settings.favicon)}">` : ''}${ctx.rssUrl ? `<link rel="alternate" type="application/rss+xml" title="${esc(site.name)}" href="${esc(ctx.rssUrl)}">` : ''}
<style nonce="${esc(nonce)}">:root{${vars}}
${css}</style>
${lds.map((o) => ldScript(o, nonce)).join('\n')}
${gatedCode(settings.head_code || '', cookie, showBanner)}
${gatedCode(content.head_code || '', cookie, showBanner)}
</head><body>
${renderNav(settings.nav, full)}
<main>
${body}
</main>
${settings.footer || showBanner ? `<footer class="site-foot">${settings.footer ? paragraphs(settings.footer) : ''}${showBanner ? '<p><a href="#" data-rh-ck-open>Cookie settings</a></p>' : ''}</footer>` : ''}
${showBanner ? cookieBanner(cookie, nonce) : ''}
${pop}
<script nonce="${esc(nonce)}">window.__rh=${boot};</script>
<script nonce="${esc(nonce)}">${PAGE_JS}
${W53_JS}</script>
${gatedCode(settings.body_code || '', cookie, showBanner)}
</body></html>`;
}
const canonicalOf = (seo, ctx) => seo.canonical || ctx.canonicalUrl || '';
function jsonBoot(o) { return R.jsonForScript(o); }

// The Content-Security-Policy for a public page. A site that carries owner-written tracking code cannot be given one (the
// code is theirs and may load anything), so those pages are sent without; everything else is locked to the page's own
// nonce, https images/frames, and this origin for forms and beacons.
export function cspFor(nonce, { hasCode, appOrigin = '' }) {
  if (hasCode) return '';
  const connect = ["'self'", /^https?:\/\/[a-z0-9.:-]+$/i.test(appOrigin) ? appOrigin : ''].filter(Boolean).join(' ');
  return `default-src 'none'; img-src https: data: 'self'; media-src https: 'self'; font-src https: data: 'self'; style-src 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src https:; connect-src ${connect}; form-action 'self'; base-uri 'none'; frame-ancestors *`;
}
export const pageHasCode = (settings, content) => !!(settings?.head_code || settings?.body_code || content?.head_code);
