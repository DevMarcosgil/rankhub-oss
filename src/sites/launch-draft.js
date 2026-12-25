// The launch preview and the editable Sites draft are made from the same small
// vocabulary of blocks. No HTML, tracking fields, links or IDs come from the caller.
import { randomBytes } from 'node:crypto';
import { activity, txRetry } from '../crm/store.js';
import { fallbackApps } from '../entitlements.js';
import { cleanContent, collectRefs } from './blocks.js';
import { bad, color, slugOf, text } from './rules.js';
import { cleanSettings, MAX_SITES_PER_PROJECT, verifyRefs } from './store.js';

function copy(raw, label, max, min = 0) {
  if (raw != null && typeof raw !== 'string') bad(`${label} must be plain text`);
  const s = text(raw, { label, max, min, multiline: max > 200 });
  // Sites interprets Markdown links, bold text and query substitution tokens.
  if (/[<>]|\[.*?\]\s*\(|\{\{|\}\}|\*\*/s.test(s)) bad(`Use plain text for ${label}`);
  return s;
}
const excerpt = (s, max = 160) => {
  const line = s.trim().replace(/\s+/g, ' ');
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  const end = cut.lastIndexOf(' ');
  return (end > max * 0.6 ? cut.slice(0, end) : cut) + '…';
};
const heading = (text, level = 2) => ({ type: 'heading', level, text });
const paragraph = text => ({ type: 'text', text });
const button = (label, href) => ({ type: 'button', label, href });
const section = (...items) => ({ width: 'narrow', pad: 'large', columns: [{ span: 12, elements: items.filter(Boolean) }] });
const band = (...items) => ({ ...section(...items), bg: '#f3f6f8' });

export function buildLaunchSite(brief) {
  const name = copy(brief?.name, 'Business name', 120, 1);
  const idea = copy(brief.idea, 'Business description', 2000);
  const area = copy(brief.area, 'Service area', 160);
  const audience = copy(brief.audience, 'Audience', 500);
  const promise = copy(brief.promise, 'Promise', 1000);
  const headline = copy(brief.headline, 'Headline', 200) || name;
  const about = copy(brief.about, 'About', 4000);
  const contact = copy(brief.contact, 'Contact', 1000);
  const email = copy(brief.email, 'Email', 120);
  const phone = copy(brief.phone, 'Phone', 30);
  const primary = color(copy(brief.primary, 'Brand color', 7), '#20564e');
  if (email && !/^[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)) bad('Check the contact email');
  const dial = phone.replace(/[\s().-]/g, '');
  if (phone && !/^\+?\d{7,15}$/.test(dial)) bad('Check the contact phone number');
  if (brief.services != null && (!Array.isArray(brief.services) || brief.services.length > 20)) bad('List up to 20 services');
  const services = [...new Set((brief.services || []).map(s => copy(s, 'Service', 200)).filter(Boolean))];
  const local = area ? ` in ${area}` : '';
  const focus = services.join(' · ');
  const summary = idea || focus || promise || headline;
  const contactButton = button('Get in touch', 'page:contact');
  const offerings = [];
  for (let i = 0; i < services.length; i += 3) {
    const row = services.slice(i, i + 3);
    offerings.push({
      width: 'normal', pad: 'medium', bg: '#f3f6f8',
      columns: row.map(s => ({ span: 12 / row.length, elements: [heading(s)] })),
    });
  }
  const nav = ['Home', 'Services', 'About', 'Contact'].map(label => ({ label, href: 'page:' + label.toLowerCase() }));
  const pages = [
    {
      slug: 'home', title: copy(brief.title, 'Search title', 110) || excerpt(name + local, 120),
      description: copy(brief.description, 'Search description', 250) || excerpt(`${name}${local} — ${summary}`),
      sections: [
        section(heading(headline, 1), summary !== headline && paragraph(summary), button('Explore services', 'page:services')),
        band(heading(area ? 'Our work' + local : 'Who we help'), audience && paragraph(audience),
          promise && promise !== summary && paragraph(promise), button('More about us', 'page:about')),
      ],
    },
    {
      slug: 'services', title: excerpt('Services | ' + name, 120),
      description: excerpt(`Explore services from ${name}${local}. ${focus || summary}`),
      sections: [
        section(heading(excerpt('Services' + local, 200), 1), paragraph(idea || promise || headline)),
        ...offerings,
        section(heading('How do I compare estimates?'),
          paragraph('Start with a list of the work you need. Ask each provider about the same scope, dates, materials and any extra fees.'),
          heading('How can I choose a provider?'),
          paragraph('Ask about relevant experience and request a written scope. Confirm what is included before you book.')),
        section(heading('What do you need?'), paragraph('Tell us which services interest you and when you need them.'), contactButton),
      ],
    },
    {
      slug: 'about', title: excerpt('About | ' + name, 120),
      description: excerpt(`About ${name}. ${about || summary}`),
      sections: [
        section(heading('About ' + name, 1), paragraph(about || summary)),
        band(heading('Our focus'), audience && paragraph(audience), area && paragraph('Service area • ' + area),
          promise && paragraph(promise), button('View services', 'page:services')),
      ],
    },
    {
      slug: 'contact', title: excerpt('Contact | ' + name, 120),
      description: excerpt(`Contact ${name}${local} about services, availability and next steps. ${contact}`),
      sections: [
        section(heading('Contact ' + name, 1), contact && paragraph(contact),
          email && paragraph(email), email && button('Send an email', 'mailto:' + email),
          phone && button('Call ' + phone, 'tel:' + dial)),
        band(heading('What to include'), paragraph('Describe what you need, any key dates and the best way to reach you.'),
          area && paragraph('Service area • ' + area), button('Review services', 'page:services')),
      ],
    },
  ];
  const settings = cleanSettings({
    nav, theme: { primary }, footer: [name, area, phone, email].filter(Boolean).join(' · '),
    seo: { description: pages[0].description },
    business: { auto: true, type: area ? 'LocalBusiness' : 'Organization', name, phone, email },
  });
  return { nav, settings, pages };
}

// Accept an open crm/store transaction so a launch confirmation and its draft
// can commit together. Scope comes from the session, never from brief data.
export async function saveLaunchSite(scope, brief, db, formToken) {
  if (!db) return txRetry(conn => saveLaunchSite(scope, brief, conn, formToken));
  const { workspaceId, projectId, userId } = scope || {};
  const ids = [workspaceId, projectId];
  if (![...ids, userId].every(id => Number.isSafeInteger(id) && id > 0)) bad('Choose a workspace and project', 403);
  const owner = await db.get(`SELECT w.plan FROM workspaces w
    JOIN workspace_members m ON m.workspace_id=w.id AND m.role='owner'
    JOIN users u ON u.id=m.user_id
    WHERE w.id=? AND m.user_id=? AND u.workspace_id=w.id AND u.role='owner' FOR UPDATE`, [workspaceId, userId]);
  if (!owner) bad('Only the workspace owner can create a launch draft', 403);
  const apps = await db.all('SELECT app, status FROM workspace_apps WHERE workspace_id=? FOR UPDATE', [workspaceId]);
  if (!(apps.length ? apps.some(r => r.app === 'crm' && r.status === 'active') : fallbackApps(owner.plan).has('crm'))) bad('Enable CRM to save a website', 403);
  if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', ids)) bad('Project not found', 404);
  const count = await db.get('SELECT COUNT(*) n FROM site_sites WHERE workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', ids);
  if (Number(count.n) >= MAX_SITES_PER_PROJECT) bad(`Use up to ${MAX_SITES_PER_PROJECT} sites per project`);
  const { settings, pages } = buildLaunchSite(brief);
  if (formToken) pages.find(p=>p.slug==='contact').sections.splice(1,0,
    section(heading('Send a request'),{type:'form',form_token:formToken,height:820}));
  const name = settings.business.name;
  const stem = slugOf(name.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''), { allowEmpty: true, max: 37 }) || 'business';
  const slug = stem + '-' + randomBytes(6).toString('hex');
  const site = await db.run(`INSERT INTO site_sites (workspace_id,project_id,name,slug,settings,created_by,kind,status)
    VALUES (?,?,?,?,?,?,'website','draft')`, [...ids, name, slug, JSON.stringify(settings), userId]);
  let home;
  for (const [position, page] of pages.entries()) {
    const content = cleanContent({ sections: page.sections, seo: { title: page.title, description: page.description } });
    await verifyRefs(db, scope, collectRefs(content));
    const row = await db.run(`INSERT INTO site_pages (workspace_id,project_id,site_id,slug,title,position,content)
      VALUES (?,?,?,?,?,?,?)`, [...ids, site.insertId, page.slug, page.title, position, JSON.stringify(content)]);
    if (!position) home = row.insertId;
  }
  await activity(db, scope, 'site.created', site.insertId, 'Launch website • ' + name);
  return { id: site.insertId, slug, href: `/crm/site-builder?project=${projectId}&page=${home}` };
}
