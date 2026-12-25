/**
 * GoHighLevel Priority Parity Wave (Off-Flagged Receivers & Workflow Helpers):
 * - Shopify OAuth callback HMAC verifier (GHL-496)
 * - TikTok & LinkedIn lead-form webhook normalizers (GHL-446, GHL-450)
 * - Click-to-WhatsApp Ad attribution extractor (GHL-455)
 * - Multi-select form trigger filter matcher (D-A3-044: "3|4|9")
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyShopifyOAuthHmac(queryParams = {}, clientSecret = '') {
  if (!clientSecret || !queryParams.hmac) return false;
  const { hmac, signature: _sig, ...rest } = queryParams;
  const message = Object.keys(rest)
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join('&');
  const digest = createHmac('sha256', clientSecret).update(message).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(String(hmac), 'hex'));
  } catch {
    return false;
  }
}

export function normalizeLeadFormWebhook(kind, payload = {}) {
  const fields = payload.fields || payload.answers || {};
  return {
    event: kind === 'tiktok_lead' ? 'tiktok_form_submitted' : 'linkedin_lead_form_submitted',
    source: kind,
    lead_id: String(payload.lead_id || payload.id || ''),
    form_id: String(payload.form_id || ''),
    contact: {
      name: String(fields.full_name || fields.name || '').trim(),
      email: String(fields.email || '').trim().toLowerCase(),
      phone: String(fields.phone_number || fields.phone || '').trim(),
    },
    received_at: new Date().toISOString(),
  };
}

export function extractWhatsAppAdAttribution(inboundMessage = {}) {
  const ref = inboundMessage.referral;
  if (!ref || String(ref.source_type || '').toLowerCase() !== 'ad') return null;
  return {
    event: 'click_to_whatsapp_ads',
    source_type: 'ad',
    source_id: ref.source_id || null,
    headline: ref.headline || null,
    ctwa_clid: ref.ctwa_clid || null,
  };
}

export function serializeMultiSelectIds(ids = []) {
  return Array.from(new Set(ids.map((id) => String(id).trim()).filter(Boolean))).join('|');
}

export function matchesMultiSelectFilter(filterString = '', candidateId = '') {
  const allowed = new Set(String(filterString).split('|').map((s) => s.trim()).filter(Boolean));
  return allowed.size === 0 || allowed.has(String(candidateId).trim());
}
