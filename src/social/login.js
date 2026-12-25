// The shared social login flow (GHL parity W7.5 GHL-264/265/267, Batch S). One start/callback shape for every
// OAuth network: Facebook (lists the user's Pages; the picked Page is saved as the project's meta connection, and
// its linked Instagram business account as the instagram connection), Instagram (a direct login entry as well as
// the via-Facebook path), and LinkedIn (profile or one of the member's organizations as the author).
// App credentials come from the environment (SOCIAL_FB_APP_ID/SECRET, SOCIAL_IG_APP_ID/SECRET,
// SOCIAL_LINKEDIN_CLIENT_ID/SECRET): with none set the flow answers "not configured" — the code is complete, the
// keys are the operator's. Behind CRM_SOCIAL_LOGIN; tokens are saved sealed via saveProjectConnection and are
// never rendered back. http is injectable so tests never reach a network.
import { config } from '../config.js';
import { fail } from '../crm/store.js';
import { saveProjectConnection } from '../connections.js';

const GRAPH = 'https://graph.facebook.com/v21.0';
export const PROVIDERS = {
  facebook: { label: 'Facebook', appId: () => process.env.SOCIAL_FB_APP_ID || '', appSecret: () => process.env.SOCIAL_FB_APP_SECRET || '', dialog: 'https://www.facebook.com/v21.0/dialog/oauth', scope: 'pages_show_list,pages_manage_posts,pages_read_engagement,instagram_basic,instagram_content_publish' },
  instagram: { label: 'Instagram', appId: () => process.env.SOCIAL_IG_APP_ID || '', appSecret: () => process.env.SOCIAL_IG_APP_SECRET || '', dialog: 'https://api.instagram.com/oauth/authorize', scope: 'user_profile,user_media' },
  linkedin: { label: 'LinkedIn', appId: () => process.env.SOCIAL_LINKEDIN_CLIENT_ID || '', appSecret: () => process.env.SOCIAL_LINKEDIN_CLIENT_SECRET || '', dialog: 'https://www.linkedin.com/oauth/v2/authorization', scope: 'openid profile w_member_social r_organization_admin w_organization_social' },
};
export const providerReady = (p) => !!(PROVIDERS[p]?.appId() && PROVIDERS[p]?.appSecret());
export const redirectUri = (p) => `${config.appUrl}/social/login/${p}/callback`;
export function dialogUrl(p, state) {
  const prov = PROVIDERS[p]; if (!prov) fail(404, 'Unknown network');
  if (!providerReady(p)) fail(409, `${prov.label} login is not configured on this server (the app id and secret are not set). Paste a token in Connections instead, or ask the operator to set them.`);
  const u = new URL(prov.dialog);
  u.searchParams.set('client_id', prov.appId()); u.searchParams.set('redirect_uri', redirectUri(p)); u.searchParams.set('state', state); u.searchParams.set('scope', prov.scope); u.searchParams.set('response_type', 'code');
  return u.toString();
}
async function tokenExchange(p, code, http) {
  const prov = PROVIDERS[p];
  if (p === 'linkedin') {
    const res = await http('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(p), client_id: prov.appId(), client_secret: prov.appSecret() }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) fail(502, `LinkedIn answered ${res.status}`);
    return j.access_token;
  }
  if (p === 'instagram') {
    const res = await http('https://api.instagram.com/oauth/access_token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: prov.appId(), client_secret: prov.appSecret(), grant_type: 'authorization_code', redirect_uri: redirectUri(p), code }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) fail(502, `Instagram answered ${res.status}`);
    return j;
  }
  const u = new URL(`${GRAPH}/oauth/access_token`);
  u.searchParams.set('client_id', prov.appId()); u.searchParams.set('client_secret', prov.appSecret()); u.searchParams.set('redirect_uri', redirectUri(p)); u.searchParams.set('code', code);
  const res = await http(u.toString());
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) fail(502, `Facebook answered ${res.status}`);
  return j.access_token;
}
const getJson = async (http, url, token) => { const res = await http(url, { headers: { Authorization: `Bearer ${token}` } }); const j = await res.json().catch(() => ({})); if (!res.ok) fail(502, `The network answered ${res.status}`); return j; };

/** Facebook step 2: the Pages this user manages. Each carries its own Page token and linked IG account id. */
export async function facebookPages(userToken, { http = fetch } = {}) {
  const j = await getJson(http, `${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100`, userToken);
  return (j.data || []).map((p) => ({ id: String(p.id), name: String(p.name || p.id), token: p.access_token, igUserId: p.instagram_business_account?.id ? String(p.instagram_business_account.id) : '', igName: p.instagram_business_account?.username || '' }));
}
export async function saveFacebookPick(scope, page) {
  await saveProjectConnection(scope.workspaceId, scope.projectId, 'meta', { token: page.token, pageId: page.id });
  if (page.igUserId) await saveProjectConnection(scope.workspaceId, scope.projectId, 'instagram', { igUserId: page.igUserId });
  return { saved: ['facebook', ...(page.igUserId ? ['instagram'] : [])], page: page.name };
}
/** LinkedIn step 2: the member plus the organizations they administer; the pick chooses the posting author. */
export async function linkedinAuthors(token, { http = fetch } = {}) {
  const me = await getJson(http, 'https://api.linkedin.com/v2/userinfo', token);
  const person = { urn: `urn:li:person:${me.sub}`, name: me.name || 'Your profile', kind: 'person' };
  const acls = await getJson(http, 'https://api.linkedin.com/v2/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&projection=(elements*(organization~(id,localizedName)))', token).catch(() => ({ elements: [] }));
  const orgs = (acls.elements || []).map((e) => { const o = e['organization~'] || {}; return { urn: `urn:li:organization:${o.id}`, name: o.localizedName || `Organization ${o.id}`, kind: 'organization' }; }).filter((o) => !o.urn.endsWith('undefined'));
  return [person, ...orgs];
}
export async function saveLinkedinPick(scope, token, author) {
  await saveProjectConnection(scope.workspaceId, scope.projectId, 'linkedin', { token, author: author.urn });
  return { saved: ['linkedin'], author: author.name };
}
/** The whole callback for a provider: exchange the code, then either save (single choice) or return the choices. */
export async function completeLogin(scope, provider, code, { http = fetch } = {}) {
  if (!config.crm?.socialLogin) fail(404, 'Social login is not turned on for this install.');
  if (provider === 'facebook') {
    const userToken = await tokenExchange('facebook', code, http);
    const pages = await facebookPages(userToken, { http });
    if (!pages.length) fail(400, 'That Facebook account manages no Pages');
    if (pages.length === 1) return { done: await saveFacebookPick(scope, pages[0]) };
    return { pick: { provider, pages: pages.map(({ token, ...rest }) => rest), stash: { pages } } };
  }
  if (provider === 'linkedin') {
    const token = await tokenExchange('linkedin', code, http);
    const authors = await linkedinAuthors(token, { http });
    if (authors.length === 1) return { done: await saveLinkedinPick(scope, token, authors[0]) };
    return { pick: { provider, pages: authors.map((a) => ({ id: a.urn, name: a.name })), stash: { token, authors } } };
  }
  if (provider === 'instagram') {
    const j = await tokenExchange('instagram', code, http);
    // The direct Instagram login (Basic Display) yields a user token + id; publishing still runs through the Meta
    // connection, so this saves the identity the via-Facebook path would, and says so on the Accounts tab.
    await saveProjectConnection(scope.workspaceId, scope.projectId, 'instagram', { token: j.access_token, igUserId: String(j.user_id || '') });
    return { done: { saved: ['instagram'], page: 'Instagram (direct login)' } };
  }
  fail(404, 'Unknown network');
}
export async function completePick(scope, provider, stash, pickId) {
  if (provider === 'facebook') { const page = (stash.pages || []).find((p) => p.id === String(pickId)); if (!page) fail(400, 'That Page is not in the list'); return saveFacebookPick(scope, page); }
  if (provider === 'linkedin') { const author = (stash.authors || []).find((a) => a.urn === String(pickId)); if (!author) fail(400, 'That author is not in the list'); return saveLinkedinPick(scope, stash.token, author); }
  fail(404, 'Unknown network');
}
