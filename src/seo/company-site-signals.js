// Read-only public company facts. JSON-LD contexts and links are never fetched.
// Discard addresses below locality level, contacts, individual biographies,
// reviews, identifiers and unstructured text before persisting the projection.
import { marketDomain } from './market-evidence.js';
import { states } from '../ros/license-directory.js';

const ORGANIZATIONS = new Set([
  'Organization', 'Corporation', 'LocalBusiness', 'ProfessionalService', 'HomeAndConstructionBusiness',
  'Electrician', 'GeneralContractor', 'HVACBusiness', 'HousePainter', 'Locksmith', 'MovingCompany',
  'Plumber', 'RoofingContractor', 'Store', 'AutomotiveBusiness', 'RealEstateAgent', 'Restaurant', 'LodgingBusiness',
]);
const PLACE_TYPES = new Set(['Place', 'AdministrativeArea', 'State', 'Country', 'City', 'County']);
const businessTerms = /\b(?:llc|l\.l\.c|inc|incorporated|limited|ltd|pllc|corp|corporation|company|group|contractors?|services|builders|roofing|construction|landscaping|hvac|plumbing|electric|electrical|painting|remodeling|restoration|supply|solutions)\b/i;
const people = /\b(?:owner|ceo|director|founder|person|staff|employee|profile|attorney|agent|realtor|mr|mrs|ms|dr)\b/i;
const privatePath = /(?:^|[-_/])(?:people|staff|team|about-us|agents?|users?|profiles?|employees?|person|directors?|owners?|biography|authors?|founders?|patients?|careers?|account|login|password|invite|reset|private|members?|client|customer|contact|testimonials?)(?=[-_/]|$)/i;
const services = /(?:^|[-_/])(?:services?|service-areas?|products?|solutions?|roof|roofing|gutters?|solar|siding|insulation|windows?|doors?|restoration|repairs?|remodeling|renovation|construction|cleaning|plumbing|hvac|electrical|landscaping|painting|flooring|concrete|fencing|paving|tree-care|tree-removal|pest-control|commercial|residential)(?=[-_/]|$)/i;
const array = x => Array.isArray(x) ? x : x == null ? [] : [x];
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const types = x => array(x?.['@type']).slice(0, 8).filter(t => typeof t === 'string').map(t => t.replace(/^https?:\/\/schema\.org\//, ''));
const token = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const clean = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
const agencies = new Map(states.map(s => [new URL(s.url).href.replace(/\/$/, ''), s.agency]));

function nameOf(value, domain) {
  const name = clean(value);
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’&()-]{1,98}$/u.test(name) ||
    /\d{4}|(?:\d\D*){7}/.test(name) || people.test(name)) return '';
  return businessTerms.test(name) || token(name) === token(domain.split('.')[0]) ? name : '';
}

function place(value) {
  const label = clean(value);
  if (!/^[\p{L}][\p{L}\p{M} .,'’()-]{0,63}$/u.test(label) || people.test(label) ||
    /\b(?:street|avenue|road|suite|boulevard|apt|address|phone|email)\b/i.test(label)) return '';
  return label;
}

function office(address) {
  if (!object(address) || (address['@type'] && !types(address).includes('PostalAddress'))) return '';
  const city = place(address.addressLocality);
  if (!city) return '';
  const country = address.addressCountry;
  return [city, place(address.addressRegion), place(object(country) ? country.name : country)].filter(Boolean).join(', ');
}

function integer(value) {
  return typeof value === 'number' || typeof value === 'string' ?
    (/^[1-9]\d{0,6}$/.test(String(value)) ? String(value) : '') : '';
}

function rating(input) {
  if (!object(input) || (input['@type'] && !types(input).includes('AggregateRating'))) return '';
  const max = integer(input.bestRating ?? 5);
  const count = integer(input.reviewCount) || integer(input.ratingCount);
  const score = input.ratingValue;
  if (!max || Number(max) > 100 || !count || !['number', 'string'].includes(typeof score) ||
    !/^\d{1,3}(?:\.\d{1,2})?$/.test(String(score)) || Number(score) > Number(max)) return '';
  return score + '/' + max + ' from ' + count + (integer(input.reviewCount) ? ' reviews' : ' ratings');
}

function year(value) {
  if (!['string', 'number'].includes(typeof value) || !/^\d{4}(?:-\d\d-\d\d)?$/.test(String(value))) return '';
  const date = new Date(String(value));
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1600 || date > Date.now() ||
    !date.toISOString().startsWith(String(value))) return '';
  return String(date.getUTCFullYear());
}

function urlOf(value, base) {
  if (typeof value !== 'string' || value.length > 1024 || /[\\\u0000-\u001f]/.test(value)) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    url.search = ''; url.hash = '';
    return url;
  } catch { return null; }
}

const belongs = (url, domain) => url && [domain, 'www.' + domain].includes(url.hostname);

export function safePageText(value) {
  const text = clean(value);
  if (/@|\+?\d(?:[\s()+.-]*\d){6}|\b(?:owner|founder|director|staff|ceo|e-mail|telephone|written by|ask for|contact|meet|by)\b/i.test(text)) return '';
  return text.slice(0, 160);
}

export function publicPageLink(url) {
  if (!url) return false;
  try {
    const path = decodeURIComponent(new URL(url).pathname);
    return !privatePath.test(path) && !/[@\u0000-\u001f]|\d{7}/.test(path);
  } catch { return false; }
}

function serviceLink(raw, domain) {
  const url = urlOf(raw);
  if (!belongs(url, domain) || !publicPageLink(url.href) || !services.test(url.pathname) ||
    !/^(?:\/[a-z0-9][a-z0-9_-]{0,60}){1,3}\/?$/i.test(url.pathname)) return null;
  return url.href;
}

// Only business-specific routes on known origins. A generic social handle
// must resemble the site's brand, even when presented as a sameAs property.
function matchesBrand(name, domain) {
  const brand = token(domain.split('.')[0]);
  if (brand.length < 3) return false;
  const handle = token(name);
  return ['', 'inc', 'llc', 'ltd', 'co', 'corp', 'company', 'official'].some(suffix => handle === brand + suffix);
}

function profile(raw, domain) {
  const url = urlOf(raw);
  if (!url) return null;
  const host = url.hostname.replace(/^www\./, '');
  const path = url.pathname.replace(/\/$/, '');
  const agency = agencies.get(url.href.replace(/\/$/, ''));
  if (agency) return ['permits', 'Agency linked by website', agency, url.href];
  const routes = {
    'linkedin.com': ['social', 'LinkedIn company', /^\/company\/([\w.-]+)$/i],
    'facebook.com': ['social', 'Facebook', /^\/([\w.-]+)$/i],
    'instagram.com': ['social', 'Instagram', /^\/([\w.-]+)$/i],
    'x.com': ['social', 'X', /^\/([\w]+)$/i],
    'twitter.com': ['social', 'Twitter', /^\/([\w]+)$/i],
    'youtube.com': ['social', 'YouTube', /^\/(?:@|c\/)([\w.-]+)$/i],
    'tiktok.com': ['social', 'TikTok', /^\/@([\w.-]+)$/i],
    'pinterest.com': ['social', 'Pinterest', /^\/([\w.-]+)$/i],
    'yelp.com': ['reviews', 'Yelp business', /^\/biz\/([\w.-]+)$/i],
    'trustpilot.com': ['reviews', 'Trustpilot business', /^\/review\/([\w.-]+)$/i],
    'google.com': ['maps', 'Google Maps place', /^\/maps\/place\/([\w.+-]+)$/i],
  };
  const route = Object.hasOwn(routes, host) && routes[host];
  if (!route) return null;
  const [kind, label, pattern] = route;
  const handle = path.match(pattern)?.[1];
  if (!handle || handle.length > 80 || /\d{7}/.test(handle)) return null;
  if (host === 'trustpilot.com' ? marketDomain(handle) !== domain : !matchesBrand(handle, domain)) return null;
  return [kind, label + ' link', handle, url.href];
}

function organization(node, domain, base) {
  const kind = types(node);
  if (!kind.some(t => ORGANIZATIONS.has(t)) || kind.includes('Person')) return false;
  // Exclude site vendors, publishers and other businesses described on the same page.
  const refs = [node.url, node['@id']].filter(x => x != null);
  if (!refs.length) return matchesBrand(nameOf(node.legalName, domain), domain) || matchesBrand(nameOf(node.name, domain), domain);
  return refs.every(raw => {
    const u = urlOf(raw, base);
    return belongs(u, domain) && u.pathname === '/';
  });
}

export function extractCompanyFacts($, root, domain) {
  const companies = [], links = new Set();
  const addLink = raw => {
    if (links.size >= 12) return;
    const link = profile(raw, domain);
    if (link) links.add(link[3]);
  };
  // Limit work on third-party markup. Skip malformed documents independently.
  let remaining = 192000;
  for (const script of $('script[type]').toArray().slice(0, 100)) {
    if (companies.length >= 4 || remaining <= 0) break;
    if (!/^application\/ld\+json(?:;|$)/i.test($(script).attr('type').trim())) continue;
    const source = $(script).text();
    if (source.length > remaining) continue;
    remaining -= source.length;
    let data;
    try { data = JSON.parse(source); } catch { continue; }
    const nodes = array(data).slice(0, 24).flatMap(v => object(v) ? [v, ...array(v['@graph']).slice(0, 48)] : []);
    for (const node of nodes.slice(0, 64)) {
      if (companies.length >= 4) break;
      if (!object(node) || !organization(node, domain, root)) continue;
      const places = array(node.areaServed).slice(0, 8).map(area => {
        if (!object(area)) return place(area);
        const kind = types(area);
        return kind.length && kind.every(t => PLACE_TYPES.has(t)) ? place(area.name) : '';
      }).filter(Boolean);
      const employees = node.numberOfEmployees;
      const staff = integer(object(employees) && types(employees).includes('QuantitativeValue') ? employees.value : employees);
      const company = {
        name: nameOf(node.name, domain), legalName: nameOf(node.legalName, domain), founded: year(node.foundingDate),
        employees: staff, rating: rating(node.aggregateRating),
        offices: array(node.address).slice(0, 5).map(office).filter(Boolean), places,
      };
      companies.push(company);
      for (const href of array(node.sameAs).slice(0, 16)) addLink(href);
      for (const href of array(node.hasMap).slice(0, 4)) addLink(href);
    }
  }
  for (const el of $('a[href]').toArray().slice(0, 300)) addLink($(el).attr('href'));
  return { companies, profiles: [...links] };
}

function observedDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)?$/.test(value)) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date <= Date.now() && date.toISOString().startsWith(value.slice(0, 10)) ? value.slice(0, 10) : '';
}

export function companySiteSignals(domain, page, changes) {
  const root = urlOf(page?.url);
  const observedOn = observedDate(page?.observedAt);
  if (!domain || marketDomain(domain) !== domain || page?.status !== 'observed' || !observedOn ||
    !belongs(root, domain) || root.pathname !== '/') return [];
  const facts = [], seen = new Set();
  const add = (kind, label, value, url = root.href) => {
    if (!value || facts.length >= 60) return;
    const id = JSON.stringify([kind, label, value, url]);
    if (seen.has(id)) return;
    seen.add(id);
    facts.push({ kind, label, value, source: 'Company website via Firecrawl', url, observedOn });
  };
  for (const c of array(page.business?.companies).slice(0, 4)) {
    if (!object(c)) continue;
    const legal = nameOf(c.legalName, domain), name = nameOf(c.name, domain);
    add('identity', 'Declared legal name', legal);
    if (name !== legal) add('identity', 'Business name', name);
    add('identity', 'Declared founding year', year(c.founded));
    add('team', 'Declared employees', integer(c.employees));
    for (const city of array(c.offices).slice(0, 5)) add('offices', 'Listed office locality', place(city));
    for (const city of array(c.places).slice(0, 8)) add('offices', 'Declared service area', place(city));
    if (typeof c.rating === 'string' && /^\d{1,3}(?:\.\d{1,2})?\/\d{1,3} from \d{1,7} (?:reviews|ratings)$/.test(c.rating)) {
      add('reviews', 'Website-reported rating', c.rating);
    }
  }
  for (const raw of array(page.business?.profiles).slice(0, 12)) {
    const entry = profile(raw, domain);
    if (entry) add(...entry);
  }
  const comparable = observedDate(changes?.previousDate);
  const previous = comparable && comparable < observedOn ? changes : null;
  const paths = links => new Set(array(links).slice(0, 24).map(item => serviceLink(item?.url, domain)).filter(Boolean));
  const current = paths(page.links), added = paths(previous?.added);
  for (const url of current) add('content', added.has(url) ? 'New service link' : 'Service link', new URL(url).pathname, url);
  for (const url of paths(previous?.missing)) if (!current.has(url)) add('content', 'Service link absent from sample', new URL(url).pathname);
  return facts;
}
