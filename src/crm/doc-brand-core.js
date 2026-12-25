// Pure identity policy shared by Field/CRM PDFs. Never guess contact data or
// use a workspace's company profile/logo on an unrelated project.
export const NAVY = '#1f3a5f';
export const MAX_DOC_LOGO_BYTES = 200 * 1024;
export const pick = (...values) => values.map(v => String(v ?? '').trim()).find(Boolean) || '';

function host(domain) {
  const value = pick(domain);
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return '';
    return url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch { return ''; }
}

export function docLogo(v) {
  const value = pick(v);
  // Bound encoded input before regex/decoding; PDF rendering additionally limits PNG dimensions.
  if (value.length > Math.ceil(MAX_DOC_LOGO_BYTES / 3) * 4 + 25) return '';
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m || m[2].length % 4 !== 0) return '';
  const bytes = m[2].length / 4 * 3 - (m[2].endsWith('==') ? 2 : m[2].endsWith('=') ? 1 : 0);
  return bytes <= MAX_DOC_LOGO_BYTES ? value : '';
}

const colorOf = v => /^#[0-9a-f]{6}$/i.test(v || '') ? v : '';
const sameName = (a, b) => !!a && !!b && a.toLowerCase().replace(/\s+/g, ' ') === b.toLowerCase().replace(/\s+/g, ' ');

export function documentIdentity({ snapshot = {}, settings = {}, project = null, profile = null, workspaceBrand = {},
  singleProject = false, extra = {}, layout = {}, salesRep = '' } = {}) {
  const projectHost = host(project?.domain);
  const companyHost = host(profile?.branded_domain);
  const workspaceMatches = !!project && (companyHost ? projectHost === companyHost : singleProject);
  const company = workspaceMatches ? profile || {} : {};
  const workspace = workspaceMatches ? workspaceBrand : {};
  const cityState = [pick(company.city), pick(company.state)].filter(Boolean).join(', ');
  const locality = [cityState, pick(company.postal_code)].filter(Boolean).join(' ');
  const profileAddress = [pick(company.address_line), locality].filter(Boolean).join('\n');
  const name = pick(snapshot.name, settings.business_name, company.trade_name, company.legal_name, project?.name, 'Our company');
  const contact = pick(extra.contact_name);
  const representative = pick(company.rep_name);
  const salesperson = pick(salesRep, contact, representative);
  const contactPhone = pick(sameName(salesperson, contact) ? extra.contact_phone : '',
    sameName(salesperson, representative) ? company.rep_phone : '');
  return {
    name, contact_name: pick(contact, representative), salesperson_name: salesperson, contact_phone: contactPhone,
    address: pick(snapshot.address, settings.business_address, profileAddress),
    phone: pick(snapshot.phone, settings.business_phone, company.phone),
    email: pick(snapshot.email, settings.business_email),
    // The public reply address comes only from the project's own document settings
    // (docs.p<projectId>.contact_email, saved on Payments > Settings). No baked-in default:
    // a business email is never guessed from the project domain.
    contact_email: pick(extra.contact_email),
    logo: layout.logo_position === 'none' ? '' : pick(docLogo(extra.logo), docLogo(workspace.logo)),
    color: pick(colorOf(layout.color), colorOf(workspace.color), NAVY),
  };
}
