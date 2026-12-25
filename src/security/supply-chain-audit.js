// src/security/supply-chain-audit.js
// Defensive supply-chain, dependency pinning, lockfile integrity, and Capacitor plugin audit guard.
// Designed to run in CI (scripts/security-preflight.mjs or npm test) against package.json and package-lock.json.
// Node 22 ESM, zero external deps.

export const VETTED_CAPACITOR_PLUGINS = Object.freeze([
  '@capacitor/core',
  '@capacitor/ios',
  '@capacitor/app',
  '@capacitor/camera',
  '@capacitor/filesystem',
  '@capacitor/geolocation',
  '@capacitor/preferences',
  '@capacitor/push-notifications',
  '@capacitor/share',
  '@capacitor/status-bar',
  '@capacitor/file-transfer',
  '@aparajita/capacitor-secure-storage',
  '@aparajita/capacitor-biometric-auth',
]);

const RISKY_RANGE_RE = /^(\*|latest|next|canary|http:\/\/|git\+http:\/\/|github:|file:\.\.)/i;
const LIFECYCLE_HOOKS = new Set(['preinstall', 'install', 'postinstall', 'prepare']);

export function auditPackageManifest(pkg = {}, {
  vettedCapacitorPlugins = VETTED_CAPACITOR_PLUGINS,
  allowExactOnly = false,
} = {}) {
  const findings = [];
  if (!pkg || typeof pkg !== 'object') {
    return { ok: false, findings: [{ severity: 'high', code: 'INVALID_MANIFEST', message: 'package.json must be an object' }] };
  }

  const allDeps = {
    ...(pkg.dependencies || {}),
    ...(pkg.devDependencies || {}),
    ...(pkg.optionalDependencies || {}),
  };

  for (const [name, range] of Object.entries(allDeps)) {
    const r = String(range || '').trim();
    if (!r || RISKY_RANGE_RE.test(r)) {
      findings.push({
        severity: 'high',
        code: 'UNSAFE_DEPENDENCY_RANGE',
        package: name,
        message: `Dependency "${name}" uses an unsafe or unpinned version range: "${r}"`,
      });
    } else if (allowExactOnly && /^[\^~><]/.test(r)) {
      findings.push({
        severity: 'medium',
        code: 'NON_EXACT_VERSION',
        package: name,
        message: `Dependency "${name}" is not exact-pinned: "${r}"`,
      });
    }

    if ((name.startsWith('@capacitor/') || name.includes('capacitor-')) && !vettedCapacitorPlugins.includes(name)) {
      findings.push({
        severity: 'high',
        code: 'UNVETTED_CAPACITOR_PLUGIN',
        package: name,
        message: `Capacitor plugin "${name}" is not in the vetted iOS App Store plugin allowlist`,
      });
    }
  }

  const scripts = pkg.scripts || {};
  for (const [hook, cmd] of Object.entries(scripts)) {
    if (LIFECYCLE_HOOKS.has(hook) && /\b(curl|wget|bash|sh|nc|powershell)\b/i.test(String(cmd || ''))) {
      findings.push({
        severity: 'critical',
        code: 'SUSPICIOUS_LIFECYCLE_SCRIPT',
        script: hook,
        message: `Lifecycle script "${hook}" invokes shell/network binary: ${String(cmd).slice(0, 120)}`,
      });
    }
  }

  return {
    ok: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length === 0,
    findings,
  };
}

export function auditLockfileIntegrity(lockfile = {}) {
  const findings = [];
  if (!lockfile || typeof lockfile !== 'object') {
    return { ok: false, findings: [{ severity: 'high', code: 'INVALID_LOCKFILE', message: 'package-lock.json must be an object' }] };
  }
  const packages = lockfile.packages || {};
  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath) continue;
    if (!meta || typeof meta !== 'object') continue;
    if (meta.link) continue;
    const resolved = String(meta.resolved || '');
    if (resolved && !resolved.startsWith('https://')) {
      findings.push({
        severity: 'high',
        code: 'NON_HTTPS_TARBALL',
        package: pkgPath,
        message: `Lockfile entry "${pkgPath}" resolves over non-HTTPS URL: ${resolved}`,
      });
    }
    if (resolved && !meta.integrity) {
      findings.push({
        severity: 'high',
        code: 'MISSING_INTEGRITY_HASH',
        package: pkgPath,
        message: `Lockfile entry "${pkgPath}" is missing a cryptographic SRI integrity hash`,
      });
    }
    if (meta.hasInstallScript) {
      findings.push({
        severity: 'medium',
        code: 'DEPENDENCY_INSTALL_SCRIPT',
        package: pkgPath,
        message: `Lockfile entry "${pkgPath}" declares hasInstallScript=true (review or run with --ignore-scripts)`,
      });
    }
  }
  return {
    ok: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length === 0,
    findings,
  };
}
