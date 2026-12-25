// Public business profiles (/pros/<domain>/): one owner-edited profile per project, rendered as a
// benefits-led public page with ProfessionalService JSON-LD — the free in-house replacement for paid
// vendor profiles. The human layer follows the Hormozi doctrine (benefits lead, NO prices anywhere,
// not even in the schema) and claims discipline: no review counts or stars are ever rendered — a
// profile shows only the facts the owner typed plus the project's own name/domain/location.
import { q, one } from './db.js';
import { config } from './config.js';

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// What an owner (or a URL) means by a domain: bare host, lower-case, no scheme, no www., no path.
export function normalizeDomain(value) {
  let d = String(value ?? '').trim().toLowerCase();
  d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (d.startsWith('www.')) d = d.slice(4);
  return d;
}

// Services arrive as a JSON array (DB), a JSON string, a newline/comma list from a textarea, or an
// array from a form post. Every shape becomes a clean list of short strings.
export function parseServices(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) { try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) list = parsed; } catch { /* fall through to lines */ } }
    if (!list.length) list = trimmed.split(/[\n,]+/);
  } else if (raw && typeof raw === 'object') list = Object.values(raw);
  return list.map((s) => String(s ?? '').trim().slice(0, 120)).filter(Boolean).slice(0, 20);
}

const clean = (value, max) => String(value ?? '').trim().slice(0, max);

export async function getProjectProfile(workspaceId, projectId) {
  const row = await one('SELECT * FROM project_profiles WHERE workspace_id = ? AND project_id = ?', [workspaceId, projectId]);
  if (!row) return null;
  return { ...row, services: parseServices(row.services), public_enabled: Number(row.public_enabled) === 1 };
}

export async function saveProjectProfile(workspaceId, projectId, fields) {
  const values = {
    tagline: clean(fields.tagline, 191),
    description: clean(fields.description, 5000),
    services: parseServices(fields.services),
    service_area: clean(fields.service_area, 191),
    phone: clean(fields.phone, 32),
    public_enabled: ['1', 'true', 'on', true, 1].includes(fields.public_enabled) ? 1 : 0,
  };
  await q(
    `INSERT INTO project_profiles (workspace_id, project_id, tagline, description, services, service_area, phone, public_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE tagline = VALUES(tagline), description = VALUES(description), services = VALUES(services),
       service_area = VALUES(service_area), phone = VALUES(phone), public_enabled = VALUES(public_enabled)`,
    [workspaceId, projectId, values.tagline, values.description || null, JSON.stringify(values.services), values.service_area, values.phone, values.public_enabled]
  );
  return getProjectProfile(workspaceId, projectId);
}

// Every project in the workspace with its profile (or null) — the Classic settings page lists them all.
export async function listWorkspaceProfiles(workspaceId) {
  const rows = await q(
    `SELECT p.id AS project_id, p.name, p.domain, pr.tagline, pr.description, pr.services, pr.service_area, pr.phone, pr.public_enabled
     FROM projects p LEFT JOIN project_profiles pr ON pr.project_id = p.id AND pr.workspace_id = p.workspace_id
     WHERE p.workspace_id = ? ORDER BY p.id`,
    [workspaceId]
  );
  return rows.map((r) => ({ ...r, services: parseServices(r.services), public_enabled: Number(r.public_enabled) === 1 }));
}

// The public lookup: an enabled profile whose project's domain matches (www. spelling included).
// Scoped by the join itself — a profile can only ever surface its own project's facts.
export async function findPublicProfile(rawDomain) {
  const bare = normalizeDomain(rawDomain);
  if (!bare || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(bare)) return null;
  const row = await one(
    `SELECT p.id AS project_id, p.workspace_id, p.name, p.domain, p.location_name,
            pr.tagline, pr.description, pr.services, pr.service_area, pr.phone
     FROM projects p JOIN project_profiles pr ON pr.project_id = p.id AND pr.workspace_id = p.workspace_id
     WHERE pr.public_enabled = 1 AND (LOWER(p.domain) = ? OR LOWER(p.domain) = ?)
     ORDER BY p.id LIMIT 1`,
    [bare, `www.${bare}`]
  );
  if (!row) return null;
  return { ...row, services: parseServices(row.services) };
}

const telHref = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return 'tel:+1' + (digits.length === 10 ? digits : digits.replace(/^1/, ''));
};

// Pure renderer (no DB): the same facts a paid vendor profile sells, served from RankHub itself.
export function renderPublicProfilePage(profile, { appUrl = config.appUrl } = {}) {
  const domain = normalizeDomain(profile.domain);
  const canonical = `${appUrl}/pros/${domain}/`;
  const name = profile.name;
  const tagline = profile.tagline || '';
  const description = profile.description || '';
  const area = profile.service_area || profile.location_name || '';
  const phone = profile.phone || '';
  const phoneHref = telHref(phone);
  const metaDescription = (tagline || description || `${name}${area ? ` — ${area}` : ''}`).slice(0, 300);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ProfessionalService',
    name,
    url: `https://${domain}/`,
    ...(tagline ? { slogan: tagline } : {}),
    ...(description ? { description } : {}),
    ...(phone ? { telephone: phone } : {}),
    ...(area ? { areaServed: area } : {}),
    ...(profile.services.length ? { makesOffer: profile.services.map((s) => ({ '@type': 'Offer', itemOffered: { '@type': 'Service', name: s } })) } : {}),
  };
  const paragraphs = description.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(name)}${tagline ? ` — ${esc(tagline)}` : ''}</title>
  <meta name="description" content="${esc(metaDescription)}" />
  <link rel="canonical" href="${esc(canonical)}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${esc(name)}${tagline ? ` — ${esc(tagline)}` : ''}" />
  <meta property="og:description" content="${esc(metaDescription)}" />
  <meta property="og:url" content="${esc(canonical)}" />
  <script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f7f5f0;color:#1e2a32;-webkit-font-smoothing:antialiased;}
    main{max-width:760px;margin:0 auto;padding:48px 20px 64px;}
    .kicker{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#e5541b;font-weight:700;margin:0 0 10px;}
    h1{margin:0 0 10px;font-size:34px;line-height:1.15;letter-spacing:-0.01em;}
    .tagline{margin:0 0 24px;font-size:19px;line-height:1.45;color:#42525e;}
    section{background:#fff;border:1px solid #e5e0d5;border-radius:12px;padding:22px 24px;margin:0 0 16px;}
    section h2{margin:0 0 10px;font-size:17px;}
    section p{margin:0 0 10px;line-height:1.6;color:#33424e;}
    section p:last-child{margin-bottom:0;}
    ul{margin:0;padding-left:20px;line-height:1.7;color:#33424e;}
    .cta{display:inline-block;background:#e5541b;color:#fff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:8px;margin-top:6px;}
    footer{margin-top:28px;font-size:13px;color:#7a8791;}
    footer a{color:#7a8791;}
  </style>
</head>
<body>
  <main>
    <p class="kicker">${esc(area || 'Local service business')}</p>
    <h1>${esc(name)}</h1>
    ${tagline ? `<p class="tagline">${esc(tagline)}</p>` : ''}
    ${paragraphs.length ? `<section><h2>About</h2>${paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n')}</section>` : ''}
    ${profile.services.length ? `<section><h2>What you get</h2><ul>${profile.services.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></section>` : ''}
    ${area || phone ? `<section><h2>Get in touch</h2>${area ? `<p>Serving ${esc(area)}.</p>` : ''}${phone ? `<p><a class="cta" href="${esc(phoneHref)}">Call ${esc(phone)}</a></p>` : ''}</section>` : ''}
    <footer>Business profile served by <a href="${esc(appUrl)}">RankHub</a> · <a href="https://${esc(domain)}/">${esc(domain)}</a></footer>
  </main>
</body>
</html>`;
}
