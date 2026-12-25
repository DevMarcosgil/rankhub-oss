// The owner can consent to Calendar and Business Profile in a single trip.
// Keep the grant sealed in the existing Field account. No new token store,
// no workspace-wide Analytics access, no automatic sync and no GBP writes.
import { config } from '../config.js';
import { createHash, randomBytes } from 'node:crypto';
import { one } from '../db.js';
import { seal, unseal } from '../vault.js';
import { makeClient } from '../integrations/gcal.js';
import { fail, txRetry } from '../crm/store.js';
import { appsFor } from '../entitlements.js';
import { directOwner } from '../launch/feature-panel.js';
import { ownedProject } from '../connections.js';
import * as google from '../integrations/google.js';
import { sqlStore, makeSqlStore, sealTokens, openTokens } from '../field/gcal-sync.js';
import { getSetup } from './contractor-setup.js';

const PROFILE = 'https://www.googleapis.com/auth/business.manage';
const scopesOf = tokens => new Set(String(tokens?.scope || '').split(/\s+/));
export const contractorGoogle = {
  http: (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(12000), redirect: 'error' }),
};

export async function canSetUp(auth) {
  if (!config.contractorOnboarding || !directOwner(auth)) return false;
  // Fail closed for these owner writes even if the layout used a fallback.
  const apps = await appsFor(auth.workspace.id);
  return apps.has('field') && apps.has('crm');
}

export async function googleStatus(scope, setup) {
  const account = await sqlStore.getAccount(scope, scope.userId);
  let profile = false;
  let connected = false;
  if (account?.tokens && account.status === 'active') {
    try {
      const tokens = openTokens(account);
      const expired = tokens.grant_end != null && !(Number(tokens.grant_end)>Date.now());
      connected = !expired && !!tokens.refresh_token && !!account.calendar_id && !account.last_error;
      profile = connected && config.contractorGoogleProfile && scopesOf(tokens).has(PROFILE) &&
        Number(setup.profile_account_id) === Number(account.id) && !!setup.profile_checked_at;
    } catch { /* A key change requires a reconnect. */ }
  }
  return {
    connected, syncOn: !!account?.sync_enabled, profile, checkedAt: profile ? setup.profile_checked_at : null,
    canRequestProfile: config.contractorGoogleProfile, available: google.isConfigured(),
  };
}

const pending = 'contractor_google_pending';
const cookie = 'rh_contract_google';
const cookieOptions = () => ({ path:'/connect/google/callback', sameSite:'lax', secure:config.isProd(), httpOnly:true });
const hash = value => createHash('sha256').update(value).digest('base64url');
const binding = wid => wid + ':' + pending;
const slot = 'SELECT status,config FROM connectors WHERE workspace_id=? AND kind=? FOR UPDATE';
const ownerSql = `SELECT u.id FROM users u JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id
  WHERE u.workspace_id=? AND u.id=? AND u.role='owner' AND m.role='owner' AND u.deactivated_at IS NULL AND u.email_verified_at IS NOT NULL`;
const verified = async (req, scope) => !req.headers.authorization && !req.auth.viaApiKey && !!req.cookies.rh_session &&
  await canSetUp(req.auth) && !!await one(ownerSql,[scope.workspaceId,scope.userId]);

// One active attempt per workspace. Store only a sealed fingerprint, never a code or session cookie.
async function claim(db, wid, attempt, status) {
  const row = await db.get(slot,[wid,pending]);
  if (row?.status !== status) return false;
  try { return unseal(row.config,binding(wid)).attempt === attempt; }
  catch { return false; }
}

export async function startGoogle(scope, input, req, reply) {
  if (!await verified(req,scope)) fail(403,'Verify your owner account before connecting Google.');
  if (!await getSetup(scope)) fail(409, 'Start setup first.');
  if (!google.isConfigured()) fail(409, 'Google is unavailable. Ask the operator to connect Google first.');
  const account = await sqlStore.getAccount(scope, scope.userId);
  if (account?.sync_enabled) fail(409, 'Turn off syncing before changing the Google connection.');
  const profile = input.profile === '1';
  if (profile && !config.contractorGoogleProfile) fail(409, 'Business Profile access is unavailable.');
  const url = new URL(google.authUrl({ workspaceId: scope.workspaceId, userId: scope.userId, projectId: scope.projectId, calendar: true }));
  url.searchParams.set('scope', [...google.CALENDAR_SCOPES, ...(profile ? [PROFILE] : [])].join(' '));
  const verifier = randomBytes(32).toString('base64url');
  const challenge = hash(verifier);
  const wid = scope.workspaceId;
  const state = google.signState({ wid, uid:scope.userId, pid:scope.projectId, contractor:1, profile, challenge });
  const attempt = hash(state + ':' + req.cookies.rh_session);
  await txRetry(async db => {
    await db.run(`INSERT INTO connectors (workspace_id,kind,config,status) VALUES (?,?,?,'pending')
      ON DUPLICATE KEY UPDATE config=VALUES(config),status='pending'`,
      [wid,pending,JSON.stringify(seal({attempt},binding(wid)))]);
    if (!await claim(db,wid,attempt,'pending')) fail(409,'Restart the Google connection.');
  });
  reply.setCookie(cookie, verifier, { ...cookieOptions(), maxAge:900 });
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

// Verify the provider response before replacing any working connection. No network inside a transaction.
async function prepare(req, state, verifier) {
  if (req.query.error) return { outcome:'denied' };
  if (!req.query.code || !google.isConfigured() || (state.profile && !config.contractorGoogleProfile)) return { outcome:'unavailable' };
  const { http } = contractorGoogle;
  const tokens = await google.exchangeCode(String(req.query.code), { http:(url,options) => {
    const body = new URLSearchParams(options.body);
    body.set('code_verifier',verifier);
    return http(url,{...options,body:body.toString()});
  } });
  const scopes = scopesOf(tokens);
  const allowed = new Set([...google.CALENDAR_SCOPES,...(state.profile ? [PROFILE] : [])]);
  const grantEnd = tokens.refresh_token_expires_in === undefined ? null : Date.now()+Number(tokens.refresh_token_expires_in)*1000;
  const expires = Date.now()+Number(tokens.expires_in)*1000;
  if (!tokens.refresh_token || !tokens.access_token || !Number.isSafeInteger(expires) || expires <= Date.now()+60000 ||
      (grantEnd !== null && !(Number.isSafeInteger(grantEnd) && grantEnd>Date.now())) ||
      !google.CALENDAR_SCOPES.every(s => scopes.has(s)) || [...scopes].some(s=>!allowed.has(s))) return { outcome:'incomplete' };
  const grant = { refresh_token:tokens.refresh_token, access_token:tokens.access_token, expires_at:expires, scope:tokens.scope, grant_end:grantEnd };
  const calendars = await makeClient({ tokens:grant,http }).listCalendars();
  const primary = calendars.find(c=>c.primary && c.id);
  if (!primary) return { outcome:'calendar' };
  let profile = false;
  if (state.profile && scopes.has(PROFILE)) {
    try {
      const result = await http('https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=1',
        { method:'GET',headers:{Authorization:'Bearer '+grant.access_token} });
      profile = result.ok && !!(await result.json()).accounts?.[0]?.name;
    } catch { /* An optional profile check cannot advertise an unconfirmed profile. */ }
  }
  return { grant, calendars, primary, profile, outcome:state.profile && !profile ? 'profile' : 'connected' };
}

async function save(db,scope,state,result) {
  const { workspaceId:wid, projectId:pid, userId:uid } = scope;
  const ids = [wid,pid];
  if (!config.contractorOnboarding || !google.isConfigured() || state.exp<=Date.now() ||
      (state.profile && !config.contractorGoogleProfile) || (result.grant.grant_end != null && result.grant.grant_end<=Date.now()) ||
      !await db.get(ownerSql+' FOR UPDATE',[wid,uid]) ||
      !await db.get('SELECT project_id FROM contractor_setups WHERE workspace_id=? AND project_id=? FOR UPDATE',ids)) return 'unavailable';
  const existing = await db.get(`SELECT sync_enabled,calendar_id FROM field_gcal_accounts
    WHERE workspace_id=? AND project_id=? AND user_id=? FOR UPDATE`,[wid,pid,uid]);
  if (existing?.sync_enabled) return 'syncing';
  const calendar = existing?.calendar_id ? result.calendars.find(c=>c.id===existing.calendar_id) : result.primary;
  if (!calendar) return 'calendar';
  const store = makeSqlStore({ q:db.run, one:db.get });
  const account = await store.upsertAccount(scope,uid,{ email:result.primary.id,tokens:sealTokens(wid,uid,result.grant) });
  await store.patchAccount(account,{ calendars:result.calendars,calendar_id:calendar.id,calendar_name:String(calendar.summary).slice(0,255) });
  const saved = await store.getAccount(scope,uid);
  if (!saved || saved.sync_enabled || saved.calendar_id!==calendar.id || openTokens(saved).refresh_token!==result.grant.refresh_token) {
    throw new Error('Calendar readback failed.');
  }
  const ref = result.profile ? saved.id : null;
  await db.run('UPDATE contractor_setups SET profile_account_id=?,profile_checked_at=? WHERE workspace_id=? AND project_id=?',
    [ref,ref ? new Date() : null,...ids]);
  const setup = await db.get('SELECT profile_account_id,profile_checked_at FROM contractor_setups WHERE workspace_id=? AND project_id=?',ids);
  if (setup?.profile_account_id!==ref || !!setup?.profile_checked_at!==!!ref) throw new Error('Profile readback failed.');
  return result.outcome;
}

// Common callback has checked the state signature and the workspace and user IDs.
export async function finishGoogle(req,reply,state) {
  const scope = {workspaceId:req.auth.workspace.id, userId:req.auth.user.id, projectId:Number(state.pid)};
  const {workspaceId:wid,projectId:pid} = scope;
  if (!await verified(req,scope)) return reply.code(403).send('Verified business owner access is required.');
  if (!Number.isSafeInteger(pid) || pid<1 || !await ownedProject(wid,pid) || !await getSetup(scope)) return reply.code(404).send('Business not found.');
  const invalid = () => reply.code(400).send('Restart the Google connection from business setup.');
  const verifier = req.cookies[cookie];
  if (!verifier || hash(verifier)!==state.challenge || typeof req.query.state!=='string') return invalid();
  const attempt = hash(req.query.state+':'+req.cookies.rh_session);
  const claimed = await txRetry(async db => {
    if (!await claim(db,wid,attempt,'pending')) return false;
    await db.run("UPDATE connectors SET status='exchanging' WHERE workspace_id=? AND kind=?",[wid,pending]);
    return claim(db,wid,attempt,'exchanging');
  });
  if (!claimed) return invalid();
  const back = code => reply.redirect('/onboarding/contractor?project='+pid+'&google='+code+'#google');
  try {
    const result = await prepare(req,state,verifier).catch(()=>({outcome:'error'}));
    const authorized = result.grant && await verified(req,scope);
    const outcome = await txRetry(async db=>{
      if (!await claim(db,wid,attempt,'exchanging')) return null;
      const code = authorized ? await save(db,scope,state,result) : result.grant ? 'unavailable' : result.outcome;
      await db.run('DELETE FROM connectors WHERE workspace_id=? AND kind=?',[wid,pending]);
      if (await db.get(slot,[wid,pending])) throw new Error('Pending consent still exists.');
      return code;
    });
    // A newer attempt owns both the slot and browser cookie. Never clear it from an older response.
    if (outcome) reply.clearCookie(cookie,cookieOptions());
    return back(outcome || 'error');
  } catch {
    return back('error');
  }
}
