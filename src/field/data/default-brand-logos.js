// Neutral offline-safe placeholder brand logos for PDF generation.
// Upload your own company logo in Workspace / Project Settings.
export const DEFAULT_BRAND_LOGOS = Object.freeze({
  crr: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  cps: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  realty: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
});

export function defaultLogoForBrand(brandKey) {
  const k = String(brandKey || '').trim().toLowerCase();
  if (k === 'crr' || k === 'acme roofing') return DEFAULT_BRAND_LOGOS.crr;
  if (k === 'cps' || k === 'acme property services') return DEFAULT_BRAND_LOGOS.cps;
  if (k === 'realty' || k === 'acme property group') return DEFAULT_BRAND_LOGOS.realty;
  return '';
}
