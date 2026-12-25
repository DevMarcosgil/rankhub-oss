// WhatsApp rules for W2.4 (GHL parity D-A2-122..129, GHL-031). Pure: no database, no network, no clock. The live calls are in wa-w24.js.
// Meta makes the last call on every template (it can still reject one that passes these checks); these checks stop the mistakes it
// is known to refuse so a template is not sent to review just to bounce back.
export const TEMPLATE_CATEGORIES = ['utility', 'marketing']; // authentication templates use Meta's own fixed format, so they are not built here
export const HEADER_FORMATS = ['none', 'text', 'image', 'video', 'document'];
export const BUTTON_TYPES = ['quick_reply', 'url', 'phone', 'trigger_link'];
export const MEDIA_KINDS = ['image', 'video', 'audio', 'document'];
export const INTERACTIVE_KINDS = ['buttons', 'list', 'cta_url', 'location', 'contact', 'flow'];
export const LIMITS = { name: 80, body: 1024, header: 60, footer: 60, buttonText: 25, buttons: 10, quickReplies: 10, urlButtons: 2, optoutText: 25,
  replyButtons: 3, replyTitle: 20, listButton: 20, listRows: 10, listSections: 10, rowTitle: 24, rowDesc: 72, interactiveBody: 1024, caption: 1024, cta: 20 };
export const OPTOUT_PAYLOAD = 'rh_optout';
const HTTPS = /^https:\/\/[^\s"'<>]{1,1900}$/i;
const LANG = /^[a-z]{2,3}(_[A-Z]{2})?$/;
const clean = (v, n) => String(v ?? '').replace(/[\r\t]+/g, ' ').trim().slice(0, n);
const err = (error) => ({ error });
const NAME = /^[a-z][a-z0-9_]{0,79}$/;

/** {{1}}, {{2}} ... in order of appearance. */
export const variablesOf = (text) => [...String(text ?? '').matchAll(/\{\{\s*(\d{1,2})\s*\}\}/g)].map((m) => Number(m[1]));

/** The variable rules Meta enforces on the body: numbered 1..n with no gaps, never first or last, never touching each other. */
export function checkVariables(text, label = 'The message') {
  const vars = variablesOf(text);
  const set = [...new Set(vars)].sort((a, b) => a - b);
  if (set.some((n, i) => n !== i + 1)) return `${label} must number its variables {{1}}, {{2}}, {{3}} with none missing`;
  if (set.length > 20) return `${label} can use up to 20 variables`;
  const t = String(text ?? '').trim();
  if (/^\{\{\s*\d+\s*\}\}/.test(t)) return `${label} cannot start with a variable`;
  if (/\{\{\s*\d+\s*\}\}[\s.!?,;:]*$/.test(t)) return `${label} cannot end with a variable`;
  if (/\{\{\s*\d+\s*\}\}\s*\{\{\s*\d+\s*\}\}/.test(t)) return `${label} cannot put two variables next to each other`;
  return '';
}

function cleanButtons(list, { category, optoutText, marketingOptout, appUrl }) {
  const raw = Array.isArray(list) ? list : [];
  const out = [];
  for (const b of raw.slice(0, 20)) {
    const type = String(b?.type || '');
    if (!BUTTON_TYPES.includes(type)) return err('A button must be a quick reply, a web link, a phone number or a tracked link');
    const text = clean(b.text, LIMITS.buttonText);
    if (!text) return err('Every button needs its text (up to 25 characters)');
    if (type === 'quick_reply') out.push({ type, text });
    else if (type === 'url') {
      const url = clean(b.url, 2000);
      if (!HTTPS.test(url.replace('{{1}}', 'x'))) return err('A web link button needs an address starting with https://');
      const dyn = url.includes('{{1}}');
      if (dyn && !url.endsWith('{{1}}')) return err('A variable in a link goes at the very end, like https://example.com/page/{{1}}');
      out.push({ type, text, url, ...(dyn ? { example: clean(b.example, 200) || 'example' } : {}) });
    } else if (type === 'phone') {
      const phone = String(b.phone || '').replace(/[^\d+]/g, '');
      if (!/^\+\d{8,15}$/.test(phone)) return err('A call button needs a full phone number like +15555550123');
      out.push({ type, text, phone });
    } else { // trigger_link: a tracked link that raises "trigger link clicked" with the contact attached
      const code = String(b.link_code || '').toLowerCase();
      if (!/^[a-f0-9]{10}$/.test(code)) return err('Choose one of your trigger links');
      out.push({ type, text, link_code: code, ...(appUrl ? { url: `${String(appUrl).replace(/\/+$/, '')}/l/${code}?k={{1}}`, example: '1.0123456789abcdef0123' } : {}) });
    }
  }
  if (category === 'marketing' && marketingOptout && !out.some((b) => b.type === 'quick_reply' && b.optout)) {
    const t = clean(optoutText, LIMITS.optoutText) || 'Stop promotions';
    out.push({ type: 'quick_reply', text: t, optout: true });
  }
  const counts = (ty) => out.filter((b) => b.type === ty).length;
  if (out.length > LIMITS.buttons) return err('Use up to 10 buttons');
  if (counts('url') + counts('trigger_link') > LIMITS.urlButtons) return err('Use up to 2 link buttons (web or tracked)');
  if (counts('phone') > 1) return err('Use one call button');
  if (counts('quick_reply') > LIMITS.quickReplies) return err('Use up to 10 quick replies');
  // Meta wants the quick replies together, after the other kinds (or before them), never interleaved.
  const kinds = out.map((b) => (b.type === 'quick_reply' ? 'q' : 'o')).join('');
  if (/q.*o.*q|o.*q.*o/.test(kinds)) return err('Put the quick-reply buttons together, before or after the link and call buttons');
  return { value: out };
}

/** The template form, checked. Returns { value: { name, language, category, body, spec } } or { error }. */
export function cleanTemplate(input = {}, opts = {}) {
  const name = clean(input.name, LIMITS.name).toLowerCase().replace(/[\s-]+/g, '_');
  if (!NAME.test(name)) return err('Name it with lowercase letters, numbers and underscores, starting with a letter (like order_update)');
  const language = clean(input.language || 'en_US', 10);
  if (!LANG.test(language)) return err('The language looks like en_US or es');
  const category = String(input.category || 'utility').toLowerCase();
  if (!TEMPLATE_CATEGORIES.includes(category)) return err('Choose utility or marketing. Authentication templates are made in Meta\'s own format');
  const body = String(input.body ?? '').replace(/\r\n/g, '\n').trim();
  if (!body) return err('Write the message text');
  if (body.length > LIMITS.body) return err('The message can be up to 1,024 characters');
  const bad = checkVariables(body);
  if (bad) return err(bad);
  const n = new Set(variablesOf(body)).size;
  const examples = Array.isArray(input.examples) ? input.examples.map((e) => clean(e, 100)) : String(input.examples ?? '').split(/\r?\n/).map((e) => clean(e, 100)).filter(Boolean);
  if (examples.length < n || examples.slice(0, n).some((e) => !e)) return err(`Give an example for each of the ${n} variable${n === 1 ? '' : 's'} (Meta asks for one so reviewers see the real use)`);
  const headerFormat = HEADER_FORMATS.includes(input.header_format) ? input.header_format : 'none';
  const header = { format: headerFormat };
  if (headerFormat === 'text') {
    header.text = clean(input.header_text, LIMITS.header);
    if (!header.text) return err('Write the header text (up to 60 characters) or choose no header');
    const hv = variablesOf(header.text);
    if (hv.length > 1 || (hv.length === 1 && hv[0] !== 1)) return err('A header can use one variable, {{1}}');
    if (hv.length) { header.example = clean(input.header_example, 100); if (!header.example) return err('Give an example for the header variable'); }
  } else if (headerFormat !== 'none') {
    header.example_url = clean(input.header_example_url, 1900);
    if (!HTTPS.test(header.example_url)) return err('A picture, video or document header needs an example file address starting with https://');
  }
  const footer = clean(input.footer, LIMITS.footer);
  if (footer && variablesOf(footer).length) return err('The footer cannot contain variables');
  const btn = cleanButtons(input.buttons, { category, optoutText: opts.optoutText, marketingOptout: opts.marketingOptout !== false, appUrl: opts.appUrl });
  if (btn.error) return btn;
  const spec = { header, examples: examples.slice(0, n), footer, buttons: btn.value };
  return { value: { name, language, category, body, spec } };
}

/** The component list Meta's create and edit calls take. Pure. */
export function buildComponents({ body, spec }) {
  const comps = [];
  const h = spec?.header || { format: 'none' };
  if (h.format === 'text') comps.push({ type: 'HEADER', format: 'TEXT', text: h.text, ...(h.example ? { example: { header_text: [h.example] } } : {}) });
  else if (['image', 'video', 'document'].includes(h.format)) comps.push({ type: 'HEADER', format: h.format.toUpperCase(), example: { header_handle: [h.example_url] } });
  const bodyComp = { type: 'BODY', text: body };
  if ((spec?.examples || []).length) bodyComp.example = { body_text: [spec.examples] };
  comps.push(bodyComp);
  if (spec?.footer) comps.push({ type: 'FOOTER', text: spec.footer });
  const buttons = (spec?.buttons || []).map((b) => {
    if (b.type === 'quick_reply') return { type: 'QUICK_REPLY', text: b.text };
    if (b.type === 'phone') return { type: 'PHONE_NUMBER', text: b.text, phone_number: b.phone };
    return { type: 'URL', text: b.text, url: b.url, ...(String(b.url || '').endsWith('{{1}}') ? { example: [String(b.url).replace('{{1}}', b.example || 'example')] } : {}) };
  });
  if (buttons.length) comps.push({ type: 'BUTTONS', buttons });
  return comps;
}

/** Components for one SEND of an approved template: its variables, a header file, and the per-contact button values. */
export function sendComponents({ body, spec }, { variables = [], headerVariable = '', headerUrl = '', contactKey = '' } = {}) {
  const comps = [];
  const h = spec?.header || { format: 'none' };
  if (h.format === 'text' && variablesOf(h.text).length) comps.push({ type: 'header', parameters: [{ type: 'text', text: clean(headerVariable, 60) || h.example || '-' }] });
  else if (['image', 'video', 'document'].includes(h.format)) {
    const link = HTTPS.test(String(headerUrl)) ? String(headerUrl) : h.example_url;
    comps.push({ type: 'header', parameters: [{ type: h.format, [h.format]: { link } }] });
  }
  const n = new Set(variablesOf(body)).size;
  if (n) comps.push({ type: 'body', parameters: Array.from({ length: n }, (_, i) => ({ type: 'text', text: clean(variables[i], 1000) || '-' })) });
  (spec?.buttons || []).forEach((b, i) => {
    if (b.type === 'quick_reply') comps.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: b.optout ? OPTOUT_PAYLOAD : `rh_qr_${i}` }] });
    else if (b.type === 'trigger_link' || (b.type === 'url' && String(b.url || '').endsWith('{{1}}'))) comps.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: b.type === 'trigger_link' ? String(contactKey || 'x') : clean(variables[n] || b.example, 200) }] });
  });
  return comps;
}

// ---------- media (D-A2-123) ----------
export function cleanMedia(input = {}) {
  const kind = String(input.kind || '');
  if (!MEDIA_KINDS.includes(kind)) return err('Choose picture, video, audio or document');
  const link = clean(input.link, 1900);
  if (!HTTPS.test(link)) return err('The file needs an address starting with https://');
  const caption = kind === 'audio' ? '' : clean(input.caption, LIMITS.caption);
  const out = { kind, link, caption };
  if (kind === 'document') out.filename = clean(input.filename, 120).replace(/[\\/:*?"<>|]+/g, '_');
  return { value: out };
}

// ---------- interactive (D-A2-124, 125) ----------
const id = (v, d) => clean(v, 200) || d;
export function cleanInteractive(input = {}) {
  const kind = String(input.kind || '');
  if (!INTERACTIVE_KINDS.includes(kind)) return err('Choose reply buttons, a list, a link button, a location, a contact card or a form');
  if (kind === 'location') {
    const lat = Number(input.latitude); const lng = Number(input.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return err('Enter a latitude between -90 and 90 and a longitude between -180 and 180');
    return { value: { kind, latitude: lat, longitude: lng, name: clean(input.name, 100), address: clean(input.address, 200) } };
  }
  if (kind === 'contact') {
    const name = clean(input.contact_name, 100); const phone = String(input.contact_phone || '').replace(/[^\d+]/g, '');
    if (!name) return err('Give the contact card a name');
    if (!/^\+?\d{8,15}$/.test(phone)) return err('Give the contact card a full phone number');
    return { value: { kind, contact_name: name, contact_phone: phone.startsWith('+') ? phone : `+${phone}` } };
  }
  const body = clean(input.body, LIMITS.interactiveBody);
  if (!body) return err('Write the message text');
  const out = { kind, body, header: clean(input.header, LIMITS.header), footer: clean(input.footer, LIMITS.footer) };
  if (kind === 'buttons') {
    const raw = (Array.isArray(input.buttons) ? input.buttons : String(input.buttons ?? '').split(/\r?\n/)).map((b) => (typeof b === 'string' ? { title: b } : b)).filter((b) => clean(b?.title, 99));
    if (!raw.length || raw.length > LIMITS.replyButtons) return err('Use 1 to 3 reply buttons');
    const titles = raw.map((b) => clean(b.title, 99));
    if (titles.some((t) => t.length > LIMITS.replyTitle)) return err('A reply button can have up to 20 characters');
    if (new Set(titles.map((t) => t.toLowerCase())).size !== titles.length) return err('Give each reply button its own text');
    out.buttons = raw.map((b, i) => ({ id: id(b.id, `btn_${i + 1}`), title: titles[i] }));
  } else if (kind === 'list') {
    out.button = clean(input.button, LIMITS.listButton);
    if (!out.button) return err('Write the text of the button that opens the list (up to 20 characters)');
    const sections = (Array.isArray(input.sections) ? input.sections : [{ title: '', rows: input.rows }]).slice(0, LIMITS.listSections);
    let total = 0;
    out.sections = [];
    for (const s of sections) {
      const rows = (Array.isArray(s.rows) ? s.rows : String(s.rows ?? '').split(/\r?\n/)).map((r) => (typeof r === 'string' ? { title: r.split('|')[0], description: r.split('|')[1] } : r)).filter((r) => clean(r?.title, 99));
      for (const r of rows) {
        if (clean(r.title, 99).length > LIMITS.rowTitle) return err('A list row title can have up to 24 characters');
        if (clean(r.description, 200).length > LIMITS.rowDesc) return err('A list row description can have up to 72 characters');
      }
      total += rows.length;
      if (rows.length) out.sections.push({ title: clean(s.title, 24), rows: rows.map((r, i) => ({ id: id(r.id, `row_${total - rows.length + i + 1}`), title: clean(r.title, 24), description: clean(r.description, 72) })) });
    }
    if (!total || total > LIMITS.listRows) return err('A list needs 1 to 10 rows');
    if (out.sections.length > 1 && out.sections.some((s) => !s.title)) return err('With more than one section, every section needs a title');
  } else if (kind === 'cta_url') {
    out.display_text = clean(input.display_text, LIMITS.cta);
    out.url = clean(input.url, 2000);
    if (!out.display_text) return err('Write the link button text (up to 20 characters)');
    if (!HTTPS.test(out.url)) return err('The link needs an address starting with https://');
  } else { // flow
    out.flow_id = clean(input.flow_id, 40);
    out.cta = clean(input.cta, LIMITS.cta) || 'Open form';
    if (!/^\d{5,30}$/.test(out.flow_id)) return err('Choose a saved form');
    out.screen = clean(input.screen, 60);
  }
  return { value: out };
}

/** The `interactive`/`location`/`contacts` part of Meta's send body. */
export function interactiveToMeta(v, { flowToken = '' } = {}) {
  if (v.kind === 'location') return { type: 'location', location: { latitude: v.latitude, longitude: v.longitude, ...(v.name ? { name: v.name } : {}), ...(v.address ? { address: v.address } : {}) } };
  if (v.kind === 'contact') return { type: 'contacts', contacts: [{ name: { formatted_name: v.contact_name, first_name: v.contact_name.split(' ')[0] }, phones: [{ phone: v.contact_phone, type: 'WORK' }] }] };
  const base = { body: { text: v.body }, ...(v.header ? { header: { type: 'text', text: v.header } } : {}), ...(v.footer ? { footer: { text: v.footer } } : {}) };
  if (v.kind === 'buttons') return { type: 'interactive', interactive: { type: 'button', ...base, action: { buttons: v.buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })) } } };
  if (v.kind === 'list') return { type: 'interactive', interactive: { type: 'list', ...base, action: { button: v.button, sections: v.sections.map((s) => ({ ...(s.title ? { title: s.title } : {}), rows: s.rows.map((r) => ({ id: r.id, title: r.title, ...(r.description ? { description: r.description } : {}) })) })) } } };
  if (v.kind === 'cta_url') return { type: 'interactive', interactive: { type: 'cta_url', ...base, action: { name: 'cta_url', parameters: { display_text: v.display_text, url: v.url } } } };
  return { type: 'interactive', interactive: { type: 'flow', ...base, action: { name: 'flow', parameters: { flow_message_version: '3', flow_id: v.flow_id, flow_cta: v.cta, flow_token: flowToken || 'rankhub', flow_action: 'navigate', ...(v.screen ? { flow_action_payload: { screen: v.screen } } : {}) } } } };
}

/** One full send body for POST /{phone_number_id}/messages. `who` is { to: digits } or { recipient: bsuid }. */
export function messageBody(who, payload, { template = null, flowToken = '', text = '' } = {}) {
  const head = { messaging_product: 'whatsapp', recipient_type: 'individual', ...who };
  if (template) return { ...head, type: 'template', template: { name: template.name, language: { code: template.language || 'en_US' }, ...(template.components?.length ? { components: template.components } : {}) } };
  if (payload?.media) {
    const m = payload.media;
    return { ...head, type: m.kind, [m.kind]: { link: m.link, ...(m.caption && m.kind !== 'audio' ? { caption: m.caption } : {}), ...(m.kind === 'document' && m.filename ? { filename: m.filename } : {}) } };
  }
  if (payload?.interactive) return { ...head, ...interactiveToMeta(payload.interactive, { flowToken }) };
  if (who.recipient && text) return { ...head, type: 'text', text: { body: String(text).slice(0, 4096), preview_url: false } }; // free text to a username
  return null;
}

// ---------- WhatsApp Flows built from a few fields (D-A2-125) ----------
export const FLOW_FIELD_TYPES = ['text', 'email', 'phone', 'textarea', 'number'];
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'field';
export function cleanFlowFields(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/\r?\n/).filter((l) => l.trim()).map((l) => { const [label, type = 'text', req = ''] = l.split(':').map((x) => x.trim()); return { label, type, required: !/^(no|optional|0|false)$/i.test(req) }; });
  if (!raw.length || raw.length > 8) return err('Use 1 to 8 questions, one per line like "Your name:text" (types: text, email, phone, textarea, number)');
  const seen = new Set(); const out = [];
  for (const f of raw) {
    const label = clean(f.label, 200); const type = FLOW_FIELD_TYPES.includes(f.type) ? f.type : '';
    if (!label) return err('Every question needs a label of up to 20 characters');
    if (label.length > 20) return err(`"${label.slice(0, 24)}" is too long; a question label can have up to 20 characters`);
    if (!type) return err(`"${label}" has an unknown type. Use text, email, phone, textarea or number`);
    let key = slug(label); while (seen.has(key)) key += '_x'; seen.add(key);
    out.push({ key, label, type, required: f.required !== false });
  }
  return { value: out };
}
/** Flow JSON for Meta's Flows API (one screen, one form). */
export function flowJson(fields, { title = 'Details', submit = 'Send' } = {}) {
  const kinds = { text: 'text', email: 'email', phone: 'phone', number: 'number' };
  const children = fields.map((f) => (f.type === 'textarea'
    ? { type: 'TextArea', name: f.key, label: f.label, required: !!f.required }
    : { type: 'TextInput', name: f.key, label: f.label, 'input-type': kinds[f.type] || 'text', required: !!f.required }));
  children.push({ type: 'Footer', label: clean(submit, 35) || 'Send', 'on-click-action': { name: 'complete', payload: Object.fromEntries(fields.map((f) => [f.key, `\${form.${f.key}}`])) } });
  return { version: '3.1', screens: [{ id: 'FORM', title: clean(title, 30) || 'Details', terminal: true, success: true, layout: { type: 'SingleColumnLayout', children: [{ type: 'Form', name: 'form', children }] } }] };
}

/** What a Flow answer or a button tap in a webhook message means. Pure. */
export function replyOf(m) {
  const i = m?.interactive;
  if (m?.type === 'interactive' && i?.type === 'nfm_reply') {
    let answers = {};
    try { answers = JSON.parse(i.nfm_reply?.response_json || '{}'); } catch { answers = {}; }
    const flowToken = String(answers.flow_token || '');
    delete answers.flow_token;
    const safe = {}; for (const [k, v] of Object.entries(answers).slice(0, 30)) safe[String(k).slice(0, 60)] = String(v ?? '').slice(0, 1000);
    return { kind: 'flow', flowToken, answers: safe };
  }
  if (m?.type === 'interactive' && (i?.button_reply || i?.list_reply)) { const r = i.button_reply || i.list_reply; return { kind: 'choice', id: String(r.id || '').slice(0, 200), title: String(r.title || '').slice(0, 200) }; }
  if (m?.type === 'button') return { kind: 'choice', id: String(m.button?.payload || '').slice(0, 200), title: String(m.button?.text || '').slice(0, 200) };
  return null;
}

// ---------- scheduled template send (GHL-031) ----------
export const MAX_SCHEDULE_DAYS = 365;
export function cleanSchedule(input, { now = new Date(), when }) {
  const at = when(input.send_at);
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return err('Enter the date and time');
  if (at.getTime() < now.getTime() - 60000) return err('Pick a time that has not passed');
  if (at.getTime() > now.getTime() + MAX_SCHEDULE_DAYS * 86400000) return err('Pick a date within a year');
  return { value: { at } };
}
