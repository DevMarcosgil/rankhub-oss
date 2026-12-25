// Read-only Twilio inspection for provisioning. The caller supplies a scoped, unsealed
// project connection. Neither carrier responses nor provider errors leave this module.
import { webhookUrl } from './store.js';
import { TOKEN } from './webhooks.js';

const ACCOUNTS = 'https://api.twilio.com/2010-04-01/Accounts';
const MESSAGING = 'https://messaging.twilio.com/v1';
const isSid = (value, prefix) => typeof value === 'string' && value.startsWith(prefix) && /^[A-Z]{2}[0-9a-fA-F]{32}$/.test(value);

// Twilio's BrandRegistration and UsAppToPerson resources use different approval states.
function registrationStatus(value, brand) {
  if (value === (brand ? 'APPROVED' : 'VERIFIED')) return 'approved';
  if (value === 'PENDING' || value === (brand ? 'IN_REVIEW' : 'IN_PROGRESS')) return 'pending';
  if (value === 'FAILED' || (brand && ['SUSPENDED', 'DELETION_PENDING', 'DELETION_FAILED'].includes(value))) return 'failed';
  return 'unknown';
}

function hooksMatch(line, number) {
  // A TwiML app or SIP trunk can override the callback fields on the number.
  return typeof number.token === 'string' && TOKEN.test(number.token) &&
    !line.voice_application_sid && !line.sms_application_sid && !line.trunk_sid &&
    line.voice_method === 'POST' && line.voice_url === webhookUrl(number, 'voice') &&
    line.sms_method === 'POST' && line.sms_url === webhookUrl(number, 'sms') &&
    line.status_callback_method === 'POST' && line.status_callback === webhookUrl(number, 'status');
}

export async function inspectCarrier({ credentials, number, brandSid, serviceSid, fetchImpl = globalThis.fetch } = {}) {
  const result = { subaccount: false, number: false, webhooks: false, brand: 'unknown', campaign: 'unknown', failed: false };
  if (!credentials) return result;
  const { account_sid: account, auth_token: token } = credentials;
  const failure = () => ({ ...result, failed: true });
  if (!isSid(account, 'AC') || typeof token !== 'string' || !token.trim()) return failure();

  // One deadline covers all reads, including the response bodies. Never chase a carrier-supplied URL.
  const signal = AbortSignal.timeout(8000);
  const headers = { Authorization: 'Basic ' + Buffer.from(account + ':' + token).toString('base64'), Accept: 'application/json' };
  async function get(url) {
    const response = await fetchImpl(url, { method: 'GET', headers, signal, redirect: 'error' });
    if (!response.ok || response.redirected) throw new Error('Carrier read failed');
    const data = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Unexpected carrier response');
    return data;
  }

  try {
    const acct = await get(`${ACCOUNTS}/${account}.json`);
    if (acct.sid !== account || !isSid(acct.owner_account_sid, 'AC')) return failure();
    if (acct.status !== 'active' || acct.owner_account_sid.toLowerCase() === account.toLowerCase()) return result;
    result.subaccount = true;

    if (number) {
      if (!isSid(number.provider_sid, 'PN') || typeof number.e164 !== 'string' || !/^\+[1-9]\d{7,14}$/.test(number.e164)) return failure();
      const line = await get(`${ACCOUNTS}/${account}/IncomingPhoneNumbers/${number.provider_sid}.json`);
      if (line.account_sid !== account || line.sid !== number.provider_sid || line.phone_number !== number.e164) return failure();
      const caps = line.capabilities;
      result.number = line.status === 'in-use' && (caps?.voice ?? caps?.Voice) === true && (caps?.sms ?? caps?.SMS) === true;
      result.webhooks = result.number && hooksMatch(line, number);
    }

    if (!brandSid) return result;
    if (!isSid(brandSid, 'BN')) return failure();
    const brand = await get(`${MESSAGING}/a2p/BrandRegistrations/${brandSid}`);
    if (brand.account_sid !== account || brand.sid !== brandSid) return failure();
    result.brand = registrationStatus(brand.status, true);

    if (!serviceSid) return result;
    if (!isSid(serviceSid, 'MG')) return failure();
    const page = await get(`${MESSAGING}/Services/${serviceSid}/Compliance/Usa2p`);
    if (!Array.isArray(page.compliance) || page.meta?.next_page_url) return failure();
    if (!page.compliance.length) return result;
    const matches = page.compliance.filter(c => c?.account_sid === account &&
      c.messaging_service_sid === serviceSid && c.brand_registration_sid === brandSid);
    if (matches.length !== 1 || !isSid(matches[0].sid, 'QE')) return failure();
    const status = registrationStatus(matches[0].campaign_status, false);
    if (status === 'approved') {
      // A campaign for the correct brand can still belong to a different
      // sender. Verify this exact number is attached to the same service.
      if (!result.number) return result;
      const sender = await get(`${MESSAGING}/Services/${serviceSid}/PhoneNumbers/${number.provider_sid}`);
      if (sender.service_sid !== serviceSid || sender.account_sid !== account ||
          sender.sid !== number.provider_sid || sender.phone_number !== number.e164) return failure();
    }
    result.campaign = status;
    return result;
  } catch {
    return failure();
  }
}
