// Starting points for new sites (GHL parity wave 2, lane 11). RankHub's own layouts, written for this product: plain
// placeholder wording that tells the owner what to put where. No prices, no reviews, no claims, no copied templates.
// A template is a function so it can wire in the things only the owner has (a form, a product, a webinar). Anything not
// supplied is left out, never faked.
import { cleanContent } from './blocks.js';

const h = (text, level = 2, align = 'left') => ({ type: 'heading', text, level, align });
const p = (text, align = 'left') => ({ type: 'text', text, align });
const btn = (label, href, extra = {}) => ({ type: 'button', label, href, ...extra });
const sec = (elements, extra = {}) => ({ pad: 'large', width: 'narrow', columns: [{ span: 12, elements }], ...extra });
const cols = (list, extra = {}) => ({ pad: 'medium', width: 'wide', columns: list.map((elements) => ({ span: Math.floor(12 / list.length), elements })), ...extra });
const formEl = (o) => (o.form_token ? [{ type: 'form', form_token: o.form_token, height: 640 }] : [p('Add a form here: open the builder, choose Add element, then Form or survey.')]);

export const TEMPLATES = [
  { key: 'blank-website', kind: 'website', name: 'Blank website', blurb: 'One empty page to build on.',
    pages: () => [{ slug: 'home', title: 'Home', step_kind: 'page', sections: [sec([h('Your headline', 1, 'center'), p('Say in one sentence what you do and who it is for.', 'center')])] }] },
  { key: 'service-site', kind: 'website', name: 'Service business website', blurb: 'Home, services, about and contact pages with a menu.',
    nav: [{ label: 'Home', href: 'page:home' }, { label: 'Services', href: 'page:services' }, { label: 'About', href: 'page:about' }, { label: 'Contact', href: 'page:contact' }],
    pages: (o) => [
      { slug: 'home', title: 'Home', step_kind: 'page', sections: [
        sec([h('Your headline', 1, 'center'), p('Say in one sentence what you do and where you work.', 'center'), btn('Contact us', 'page:contact', { align: 'center' })], { pad: 'large' }),
        cols([[h('First service', 3), p('Describe it in two sentences.')], [h('Second service', 3), p('Describe it in two sentences.')], [h('Third service', 3), p('Describe it in two sentences.')]]),
      ] },
      { slug: 'services', title: 'Services', step_kind: 'page', sections: [sec([h('Services', 1), p('List what you offer, one block per service. Add your own prices only if you want them public.')])] },
      { slug: 'about', title: 'About', step_kind: 'page', sections: [sec([h('About us', 1), p('Who you are, how long you have worked here, and what customers can expect. Use only facts you can prove.')])] },
      { slug: 'contact', title: 'Contact', step_kind: 'page', sections: [sec([h('Contact', 1), ...formEl(o)])] },
    ] },
  { key: 'lead-capture', kind: 'funnel', name: 'Lead capture funnel', blurb: 'An offer page with a form, then a thank-you page.',
    pages: (o) => [
      { slug: 'offer', title: 'Offer', step_kind: 'optin', sections: [sec([h('What you are offering', 1, 'center'), p('Explain the offer and what happens after the form is sent.', 'center'), ...formEl(o)])] },
      { slug: 'thanks', title: 'Thank you', step_kind: 'thanks', sections: [sec([h('Thank you', 1, 'center'), p('Tell people when you will be in touch and what to do next.', 'center')])] },
    ] },
  { key: 'estimate-request', kind: 'funnel', name: 'Estimate request funnel', blurb: 'Landing page, request form, thank-you page.',
    pages: (o) => [
      { slug: 'start', title: 'Start', step_kind: 'sales', sections: [sec([h('Request an estimate', 1, 'center'), p('Say what you do, the area you serve, and how fast you reply.', 'center'), btn('Start your request', 'next:', { align: 'center', track: true })])] },
      { slug: 'request', title: 'Request', step_kind: 'optin', sections: [sec([h('Tell us about the job', 1), ...formEl(o)])] },
      { slug: 'thanks', title: 'Thank you', step_kind: 'thanks', sections: [sec([h('We got your request', 1, 'center'), p('Say what happens next.', 'center')])] },
    ] },
  { key: 'product-offer', kind: 'funnel', name: 'Product offer funnel', blurb: 'Sales page, order form, thank-you page. Choose your products when you build it.',
    pages: (o) => [
      { slug: 'offer', title: 'Offer', step_kind: 'sales', sections: [sec([h('Your offer', 1, 'center'), p('Describe the product and who it is for.', 'center'), btn('Order now', 'next:', { align: 'center', track: true })])] },
      { slug: 'order', title: 'Order', step_kind: 'order', sections: [sec([h('Place your order', 1), ...(o.product_ids?.length ? [{ type: 'order_form', product_ids: o.product_ids, steps: 2, button_label: 'Place order', ask_address: false, thanks_to: 'next:' }] : [p('Add products in the Store tab, then add an Order form element here.')])])] },
      { slug: 'thanks', title: 'Thank you', step_kind: 'thanks', sections: [sec([h('Thank you for your order', 1, 'center'), p('Say when and how the order will arrive.', 'center')])] },
    ] },
  { key: 'webinar-funnel', kind: 'webinar', name: 'Webinar funnel', blurb: 'Sign-up page, watch page, replay page.',
    pages: (o) => [
      { slug: 'register', title: 'Register', step_kind: 'webinar_reg', sections: [sec([h('Save your seat', 1, 'center'), p('Say what the webinar covers and who should come.', 'center'), ...(o.webinar_id ? [{ type: 'webinar_register', webinar_id: String(o.webinar_id), button_label: 'Save my seat' }] : [p('Create the webinar in the Webinars tab, then add a Webinar sign-up element here.')])])] },
      { slug: 'watch', title: 'Watch', step_kind: 'webinar_room', sections: [sec([h('Welcome', 1, 'center'), ...(o.webinar_id ? [{ type: 'webinar_player', webinar_id: String(o.webinar_id) }] : [p('Add a Webinar player element here.')])], { width: 'wide' })] },
      { slug: 'replay', title: 'Replay', step_kind: 'webinar_replay', sections: [sec([h('Watch the replay', 1, 'center'), ...(o.webinar_id ? [{ type: 'webinar_player', webinar_id: String(o.webinar_id) }] : [p('Add a Webinar player element here.')])], { width: 'wide' })] },
    ] },
  { key: 'blog-home', kind: 'blog', name: 'Blog', blurb: 'A blog home page that lists your latest posts.',
    nav: [{ label: 'Blog', href: 'page:home' }],
    pages: () => [{ slug: 'home', title: 'Blog', step_kind: 'page', sections: [sec([h('Blog', 1), { type: 'blog_list', count: 12, show_excerpt: true }], { width: 'normal' })] }] },
  { key: 'store-front', kind: 'store', name: 'Online store', blurb: 'A store front. Add products in the Store tab, then drop product blocks onto this page.',
    nav: [{ label: 'Shop', href: 'page:home' }],
    pages: (o) => [{ slug: 'home', title: 'Shop', step_kind: 'page', sections: [sec([h('Shop', 1), ...((o.product_ids || []).slice(0, 12).map((id) => ({ type: 'product', product_id: String(id), button_label: 'Add to cart', show_description: true }))), ...(o.product_ids?.length ? [] : [p('Add products in the Store tab, then add Product elements here.')])], { width: 'wide' })] }] },
];

export const templateByKey = (key) => TEMPLATES.find((t) => t.key === key) || null;
export const templatesFor = (kind) => TEMPLATES.filter((t) => t.kind === kind).map(({ key, kind: k, name, blurb }) => ({ key, kind: k, name, blurb }));

// Cleaned pages for a template, ready to insert. `opts` can carry form_token, product_ids, webinar_id.
export function buildTemplate(key, opts = {}) {
  const t = templateByKey(key);
  if (!t) return null;
  return {
    key: t.key, kind: t.kind, nav: t.nav || [],
    pages: t.pages(opts).map((pg, i) => ({ slug: pg.slug, title: pg.title, step_kind: pg.step_kind, position: i, content: cleanContent({ sections: pg.sections }) })),
  };
}
