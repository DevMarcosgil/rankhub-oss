/**
 * RankHub Pre-Launch Security Hardening — Production Boot & Launch Readiness Gate.
 */

const WEAK_SECRET_PATTERNS = [
  /^change[-_]?me/i,
  /^dev[-_]?secret/i,
  /^test/i,
  /^default/i,
  /^password/i,
  /^123456/,
  /^rankhub$/i,
];

function isWeakSecret(val) {
  if (typeof val !== 'string') return true;
  const s = val.trim();
  if (s.length < 32) return true;
  return WEAK_SECRET_PATTERNS.some((rx) => rx.test(s));
}

export function auditProductionReadiness(env = process.env) {
  const blockers = [];
  const warnings = [];
  const checks = [];

  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production';

  const sessionSecret = env.SESSION_SECRET || env.AUTH_SECRET || '';
  if (isWeakSecret(sessionSecret)) {
    blockers.push({
      id: 'SESSION_SECRET_WEAK',
      severity: 'critical',
      message: 'SESSION_SECRET / AUTH_SECRET is missing, shorter than 32 chars, or matches a weak placeholder.',
    });
  } else {
    checks.push({ id: 'SESSION_SECRET_OK', ok: true });
  }

  const vaultKeyB64 = String(env.CONNECTOR_ENCRYPTION_KEY || '').trim();
  let vaultBytes = 0;
  try {
    vaultBytes = vaultKeyB64 ? Buffer.from(vaultKeyB64, 'base64').length : 0;
  } catch {
    vaultBytes = 0;
  }
  if (vaultBytes !== 32) {
    blockers.push({
      id: 'VAULT_KEY_INVALID',
      severity: 'critical',
      message: `CONNECTOR_ENCRYPTION_KEY must base64-decode to exactly 32 bytes (AES-256); found ${vaultBytes} bytes.`,
    });
  } else {
    checks.push({ id: 'VAULT_KEY_OK', ok: true });
  }

  const trustProxy = String(env.TRUST_PROXY || '').trim().toLowerCase();
  if (trustProxy === 'true' || trustProxy === '*') {
    warnings.push({
      id: 'TRUST_PROXY_OVERPERMISSIVE',
      severity: 'high',
      message: 'TRUST_PROXY=true trusts arbitrary X-Forwarded-For/Host headers; set an explicit hop count (e.g., 1) or proxy subnet.',
    });
  } else {
    checks.push({ id: 'TRUST_PROXY_OK', ok: true });
  }

  if (isProd && String(env.COOKIE_SECURE || '1') === '0') {
    blockers.push({
      id: 'COOKIE_SECURE_DISABLED',
      severity: 'high',
      message: 'COOKIE_SECURE=0 in production allows session cookies over plaintext HTTP.',
    });
  } else {
    checks.push({ id: 'COOKIE_SECURE_OK', ok: true });
  }

  const darkFlags = ['PM_SCREENING_ENABLED', 'GHL_OUTBOUND_ENABLED', 'WP_PUSH_ENABLED'];
  for (const flag of darkFlags) {
    if (String(env[flag] || '0') === '1') {
      warnings.push({
        id: `DARK_FLAG_ON_${flag}`,
        severity: 'medium',
        message: `External/ship-dark flag ${flag} is enabled (=1). Verify owner approval before public launch.`,
      });
    }
  }

  if (!String(env.APP_ORIGIN || '').trim().startsWith('https://') && isProd) {
    warnings.push({
      id: 'APP_ORIGIN_NON_HTTPS',
      severity: 'medium',
      message: 'APP_ORIGIN should be an explicit https:// origin in production for CSRF/OAuth/tenant isolation.',
    });
  }

  const penalty = (blockers.length * 25) + (warnings.length * 8);
  const score = Math.max(0, 100 - penalty);

  return {
    ok: blockers.length === 0,
    environment: isProd ? 'production' : (env.NODE_ENV || 'development'),
    score,
    blockers,
    warnings,
    passed_checks: checks.length,
  };
}
