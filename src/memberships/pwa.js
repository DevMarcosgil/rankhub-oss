// src/memberships/pwa.js - the white-label install manifest and icon for the member portal (GHL-228). The name, colour and initial come from
// the project's own portal settings (mem_settings), never from RankHub's. The icon is a small SVG drawn here, so no image upload or fetch is needed.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const portalName = (settings) => String(settings?.portal_name || '').trim() || 'Member area';
export function manifestFor(settings, base) {
  const name = portalName(settings);
  return {
    name, short_name: name.slice(0, 12), start_url: `${base}/`, scope: `${base}/`, display: 'standalone',
    background_color: '#ffffff', theme_color: settings?.accent || '#1f3a5f',
    icons: [{ src: `${base}/icon.svg`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
  };
}
export function iconSvg(settings) {
  const initial = esc([...portalName(settings)][0]?.toUpperCase() || 'M');
  const fill = /^#[0-9a-f]{6}$/i.test(settings?.accent || '') ? settings.accent : '#1f3a5f';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="${fill}"/><text x="256" y="340" font-family="Arial, Helvetica, sans-serif" font-size="280" font-weight="700" text-anchor="middle" fill="#ffffff">${initial}</text></svg>`;
}
