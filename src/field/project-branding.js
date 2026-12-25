/**
 * Per-Project Proposal & Document Branding Helper (Zero New Tables)
 * Extends shipped spine: field_workspace_kv (src/field/settings.js branding())
 *
 * Resolution priority:
 *   1. Project-specific KV key (`branding.logo.project.<projectId>`)
 *   2. Workspace-level KV key (`branding.logo`)
 *   3. Built-in verified brand logo data-URL (`DEFAULT_BRAND_LOGOS[brandKey]`)
 */
import { defaultLogoForBrand } from './data/default-brand-logos.js';

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const PDF_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg);base64,[A-Za-z0-9+/=]+$/i;
const WEB_LOGO_RE = /^(?:https:\/\/[^\s"'<>]+|data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+)$/i;

export function projectBrandKey(projectId, field) {
  const pid = Number(projectId);
  if (!Number.isInteger(pid) || pid <= 0) return `branding.${field}`;
  return `branding.${field}.project.${pid}`;
}

export function isPdfEmbeddableLogo(logo) {
  return PDF_DATA_URL_RE.test(String(logo || '').trim());
}

export function classifyLogoForPdf(logo) {
  const raw = String(logo || '').trim();
  if (!raw) return { valid: true, pdf_embeddable: false, warning: null };
  if (!WEB_LOGO_RE.test(raw)) {
    return {
      valid: false,
      pdf_embeddable: false,
      warning: 'Logo must be an uploaded PNG/JPEG image or a valid https:// URL (SVG is blocked).',
    };
  }
  if (isPdfEmbeddableLogo(raw)) {
    return { valid: true, pdf_embeddable: true, warning: null };
  }
  return {
    valid: true,
    pdf_embeddable: false,
    warning: 'Web proposals will show this logo, but offline Proposal PDFs require an uploaded PNG or JPEG file.',
  };
}

export function normalizeHexColor(color) {
  const c = String(color || '').trim();
  return HEX_COLOR_RE.test(c) ? c.toLowerCase() : '';
}

export function resolveBrandingFromKvRows(rows = [], projectId = null, brandKey = null) {
  const map = Object.fromEntries((rows || []).map((r) => [r.k, String(r.v || '').trim()]));
  const pLogoKey = projectId ? projectBrandKey(projectId, 'logo') : null;
  const pColorKey = projectId ? projectBrandKey(projectId, 'color') : null;

  const brandDefaultLogo = brandKey ? defaultLogoForBrand(brandKey) : '';
  const rawLogo = (pLogoKey && map[pLogoKey]) || map['branding.logo'] || brandDefaultLogo || '';
  const rawColor = (pColorKey && map[pColorKey]) || map['branding.color'] || '';

  const logoCheck = classifyLogoForPdf(rawLogo);
  const logo = logoCheck.valid ? rawLogo : '';
  const color = normalizeHexColor(rawColor);

  const source =
    pLogoKey && map[pLogoKey]
      ? 'project'
      : map['branding.logo']
        ? 'workspace'
        : brandDefaultLogo
          ? 'brand_default'
          : 'none';

  return {
    logo,
    color,
    source,
    pdf_embeddable: logoCheck.pdf_embeddable,
    pdf_warning: logoCheck.warning,
  };
}

export async function readProjectBranding(qFn, workspaceId, projectId = null, brandKey = null) {
  const keys = ['branding.logo', 'branding.color'];
  if (Number.isInteger(Number(projectId)) && Number(projectId) > 0) {
    keys.push(projectBrandKey(projectId, 'logo'), projectBrandKey(projectId, 'color'));
  }
  const placeholders = keys.map(() => '?').join(',');
  const rows = await qFn(
    `SELECT k, v FROM field_workspace_kv WHERE workspace_id = ? AND k IN (${placeholders})`,
    [Number(workspaceId), ...keys]
  ).catch(() => []);
  return resolveBrandingFromKvRows(rows, projectId, brandKey);
}
