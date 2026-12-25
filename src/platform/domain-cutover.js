import { targetReady } from './domain-readback.js';
// src/platform/domain-cutover.js — Domain Cutover Readiness & Frozen-Domain Guard
// Protects acmeroofing.example (permanently frozen/read-only) and validates
// ops.example.com -> verticalagent.app cutover prerequisites.

import { fail } from '../crm/store.js';

export const FROZEN_DOMAINS = Object.freeze(['acmeroofing.example', 'www.acmeroofing.example']);

export function normalizeHost(raw = '') {
  return String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

export function auditDomainCutover({
  sourceDomain = 'ops.example.com',
  targetDomain = 'verticalagent.app',
  sslValid = false,
  oauthCallbacksUpdated = false,
  cookieDomainUpdated = false,
  iosAssociatedDomainsUpdated = false,
} = {}) {
  const src = normalizeHost(sourceDomain);
  const tgt = normalizeHost(targetDomain);

  if (FROZEN_DOMAINS.includes(src) || FROZEN_DOMAINS.includes(tgt)) {
    fail(403, 'acmeroofing.example is permanently frozen and cannot be modified by domain cutover.');
  }
  if (src !== 'ops.example.com' || tgt !== 'verticalagent.app') {
    fail(400, 'Only the approved launch domains can be assessed.');
  }

  const checks = [
    { key: 'ssl', label: `TLS certificate active on ${tgt}`, passed: sslValid === true },
    { key: 'oauth', label: `Google OAuth redirect URIs include https://${tgt}/auth/google/callback`, passed: oauthCallbacksUpdated === true },
    { key: 'cookies', label: `Session cookie domain & CORS origin updated for ${tgt}`, passed: cookieDomainUpdated === true },
    { key: 'ios_aasa', label: `iOS Universal Links (apple-app-site-association) hosted on ${tgt}`, passed: iosAssociatedDomainsUpdated === true },
  ];

  return {
    source_domain: src,
    target_domain: tgt,
    frozen_domains_protected: FROZEN_DOMAINS,
    ready: checks.every((c) => c.passed),
    checks,
    recommended_redirect: `After separate release verification, anonymous GET https://${src}/ only → https://${tgt}/`,
  };
}

// Release-operator evidence, never a browser-controlled field. A passing audit
// questionnaire alone cannot activate a permanent redirect.
const required = ['home','tls','oauth','cookies','ios','health','migrations','boards','facility','callbacks','releaseApproved'];
export async function guestHome(req, settings, native, env = process.env, now = Date.now()) {
  if (!settings.verticalAgentLanding || !settings.verticalAgentHome || req.auth || native ||
      !['GET','HEAD'].includes(req.method) || req.url !== '/' || req.headers.authorization) return null;
  const host = String(req.headers.host || '').toLowerCase();
  if (host === 'verticalagent.app' || host === 'verticalagent.app:443') return 'landing';
  if (!['ops.example.com','ops.example.com:443'].includes(host) || req.headers.cookie ||
      !settings.verticalAgentRedirect || settings.appUrl !== 'https://verticalagent.app') return null;
  let proof;
  try { proof = JSON.parse(settings.domainHomeReceipt); } catch { return null; }
  if (!proof || proof.origin !== settings.appUrl || !/^[a-f0-9]{40}$/.test(env.APP_COMMIT || '') ||
      proof.commit !== env.APP_COMMIT || !required.every(k => proof[k] === true)) return null;
  const when = typeof proof.verifiedAt === 'string' ? Date.parse(proof.verifiedAt) : NaN;
  if (!Number.isFinite(when) || when > now || now - when >= 86400000) return null;
  return (await targetReady(proof.commit, proof.expectedMigrations)) ? 'redirect' : null;
}
