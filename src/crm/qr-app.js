// GoHighLevel parity W5.5 (D-A4-086): app store QR codes with device routing. A tracked app code (kind app) sends an iPhone or
// iPad to its App Store address and an Android phone to its Google Play address; any other device gets the fallback address.
// Pure: no database, so the routing rule is tested without MariaDB.
export const APP_QR_KIND = 'app';

// link: { target_url, ios_url, android_url } as stored on a trigger link. An empty store address falls back to target_url.
export function storeFor(link, userAgent = '') {
  const ua = String(userAgent || '');
  if (link.ios_url && /\b(iPhone|iPad|iPod)\b/i.test(ua)) return link.ios_url;
  if (link.android_url && /\bAndroid\b/i.test(ua)) return link.android_url;
  return link.target_url;
}
