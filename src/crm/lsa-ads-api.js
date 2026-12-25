// src/crm/lsa-ads-api.js: the official path for Local Services leads, a DISABLED stub (lsa-leads-2026-10-06).
//
// Google Ads API resources (read-only GAQL through GoogleAdsService.SearchStream):
//   customers/{customerId}/localServicesLeads/{leadId}             LocalServicesLead: lead_type (PHONE_CALL | MESSAGE |
//       BOOKING), category_id, service_id, contact_details (phone_number, email, consumer_name), lead_status,
//       creation_date_time, locale, lead_charged, credit_details, note
//   customers/{customerId}/localServicesLeadConversations/{id}     LocalServicesLeadConversation: conversation_channel
//       (EMAIL | MESSAGE | PHONE_CALL | SMS | BOOKING), participant_type, lead, event_date_time, phone_call_details
//       (call_duration_millis, call_recording_url), message_details (text, attachment_urls)
// Query used once enabled:
//   SELECT local_services_lead.id, local_services_lead.lead_type, local_services_lead.category_id,
//          local_services_lead.contact_details, local_services_lead.lead_status, local_services_lead.creation_date_time,
//          local_services_lead.lead_charged FROM local_services_lead
//   WHERE local_services_lead.creation_date_time > '<last sync>'
// That path gives what the emails never carry: the caller's number, the charge status and the call recording.
//
// What Marcos must provide before this can run (PENDING-MARCOS.md):
//   1. a Google Ads API developer token (Basic access) from the Google Ads manager account API Center;
//   2. each LSA account's Ads customer id (the "Customer ID" printed on every LSA email, digits only), and the manager
//      (login-customer-id) if the accounts sit under one;
//   3. one Google re-consent that adds the https://www.googleapis.com/auth/adwords scope.
// Until all three exist, enabled() is false and every call returns the 'needs' object; nothing calls Google.
// The leads it would return go through the same normalizeLead + upsertLsaLead as the email path, so lead ids must be
// prefixed 'ads-<leadId>' (an email-path lead and an API lead of the same call are not matched; see the note on dedupe
// in docs when this is turned on).
export const ADS_SCOPE = 'https://www.googleapis.com/auth/adwords';

export const NEEDS = Object.freeze({
  what: 'Google Ads API access for Local Services leads',
  items: ['Google Ads API developer token (Basic access)', 'The LSA Ads customer id per account (and the manager login-customer-id, if any)', 'Google re-consent that adds the adwords scope'],
});

export function enabled() { return false; }

// Interface the email importer already satisfies: list leads newer than a time, as normalized lead objects.
export async function listLeads(/* { workspaceId, customerId, since } */) {
  return { enabled: false, needs: NEEDS, leads: [] };
}
export async function listConversations(/* { workspaceId, customerId, leadId } */) {
  return { enabled: false, needs: NEEDS, conversations: [] };
}
// The mapping it will use: LocalServicesLead -> the importer's lead shape.
export function toLead(row, customerId) {
  const l = row?.localServicesLead || row?.local_services_lead || {};
  const type = String(l.leadType || l.lead_type || '');
  const kind = type === 'PHONE_CALL' ? 'phone' : type === 'BOOKING' ? 'booking' : 'message';
  const cd = l.contactDetails || l.contact_details || {};
  return { source: 'google_lsa', lead_id: `ads-${l.id}`, kind, name: cd.consumerName || cd.consumer_name || null, phone: cd.phoneNumber || cd.phone_number || null, email: cd.email || null,
    job_type: l.categoryId || l.category_id || null, city: null, zip: null, message: null, received_at: l.creationDateTime || l.creation_date_time || null,
    lsa_customer_id: customerId || null, charged: l.leadCharged ?? l.lead_charged ?? null };
}
