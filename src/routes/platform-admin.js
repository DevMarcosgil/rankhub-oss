// Platform IT Dashboard routes (migration 898). Flag-gated: nothing mounts unless
// PLATFORM_ADMIN=1 and PLATFORM_ADMIN_USER_IDS is non-empty. Every route additionally
// requires isPlatformOperator() — a verified, MFA, internal-workspace operator session.
// Browser sessions only; API keys and MCP can never hold a platform session.
import { config } from '../config.js';
import { wantsJson } from '../security.js';
import { checkSecondFactor } from '../accounts.js';
import { q } from '../db.js';
import {
  isPlatformOperator, startSession, startAssistedSession, startDelegatedSession, endSession, bumpKillSwitch,
  setPlatformCookie, pfFail, REASON_CODES,
} from '../platform-admin/session.js';
import { verifyPlatformAuditChain } from '../platform-admin/audit.js';
import { tenantList, tenantDetail, flagPanel, failureQueue, liveSessions, listPlatformAudit } from '../platform-admin/service.js';
import { userDirectory, userRecord, platformResetUser, platformForceChangeUser, platformSuspendUser, platformRestoreUser, platformOffboardUser, platformRevokeUserSessions } from '../platform-admin/users.js';
import { delegatedGrantFor } from '../platform-admin/grants.js';
import {
  delegatedDirectory, delegatedUserRecord, delegatedTenantList, delegatedTenantInSet, delegatedAuditList,
  delegatedResetUser, delegatedForceChangeUser, delegatedSuspendUser, delegatedRestoreUser, delegatedRevokeUserSessions,
} from '../platform-admin/delegated.js';

function secure(run) {
  return async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    try {
      if (!isPlatformOperator(req.auth)) return reply.code(403).send(wantsJson(req) ? { error: 'Platform administrator access required.' } : 'Platform administrator access required.');
      return await run(req, reply);
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode || 400).send(wantsJson(req) ? { error: e.message } : e.message);
    }
  };
}

// Phase 5: the console surfaces a delegated role may reach at all. The gate
// is "operator OR live delegated grant"; every handler then branches — the
// operator path is byte-for-byte the pre-Phase-5 behavior, the delegated
// path goes through src/platform-admin/delegated.js, which enforces the
// workspace set and the non-admin target rule. Surfaces that stay
// Super-only (kill switch, Tier-3 confirm, audit verify, session-from-grant)
// keep secure() above.
function secureConsole(run) {
  return async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    try {
      if (!isPlatformOperator(req.auth) && !delegatedGrantFor(req.auth)) {
        return reply.code(403).send(wantsJson(req) ? { error: 'Platform administrator access required.' } : 'Platform administrator access required.');
      }
      return await run(req, reply);
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode || 400).send(wantsJson(req) ? { error: e.message } : e.message);
    }
  };
}

export function mountPlatformAdmin(app) {
  if (!config.platformAdmin || !config.platformAdminUserIds.length) return;
  const admin = { config: { permission: 'admin' } };
  const page = (req, reply, model) => wantsJson(req)
    ? reply.send(model)
    : reply.page('platform-admin/home.ejs', {
      title: 'IT Dashboard', auth: req.auth, projects: [], project: null, embed: false, model,
    });

  // The failure-queue home is the Super's surface (platform-wide ops data).
  // A delegated actor lands on the surface their role actually works in.
  app.get('/platform-admin', admin, secureConsole(async (req, reply) => {
    if (!isPlatformOperator(req.auth)) {
      const grant = delegatedGrantFor(req.auth);
      if (wantsJson(req)) return reply.send({ delegated: { role: grant.role, workspaces: [...grant.workspaces] } });
      return reply.redirect(grant.role === 'auditor' ? '/platform-admin/audit' : '/platform-admin/users', 303);
    }
    return page(req, reply, {
      mode: 'home', queue: await failureQueue(req.auth), flags: flagPanel(),
      sessions: await liveSessions(req.auth), reasons: REASON_CODES,
    });
  }));

  app.get('/platform-admin/tenants', admin, secureConsole(async (req, reply) => {
    if (!isPlatformOperator(req.auth)) {
      const grant = delegatedGrantFor(req.auth);
      return page(req, reply, {
        mode: 'tenants', tenants: await delegatedTenantList(req.auth, { p: req.query.page }),
        delegated: { role: grant.role },
        sessions: await liveSessions(req.auth), reasons: REASON_CODES,
      });
    }
    return page(req, reply, {
      mode: 'tenants', tenants: await tenantList(req.auth, { p: req.query.page }),
      sessions: await liveSessions(req.auth), reasons: REASON_CODES,
    });
  }));

  app.get('/platform-admin/tenants/:id', admin, secureConsole(async (req, reply) => {
    if (!isPlatformOperator(req.auth)) {
      const { grant, workspaceId } = delegatedTenantInSet(req.auth, req.params.id);
      return page(req, reply, {
        mode: 'tenant', ...(await tenantDetail(req.auth, workspaceId)),
        delegated: { role: grant.role },
        sessions: await liveSessions(req.auth), reasons: REASON_CODES,
      });
    }
    return page(req, reply, {
      mode: 'tenant', ...(await tenantDetail(req.auth, Number(req.params.id))),
      sessions: await liveSessions(req.auth), reasons: REASON_CODES,
    });
  }));

  // ---- User layer (P14–P19): directory + record are operator reads; every
  // action runs inside the live L3 session (req.platformSession) with a fresh
  // TOTP step-up verified here and the Tier-3 rails in the service.
  // Phase 5: a delegated actor reads the same pages through the scoped
  // service in delegated.js (assigned set only, 404-shape outside it); the
  // Auditor holds no user capability and is refused in the service.
  app.get('/platform-admin/users', admin, secureConsole(async (req, reply) => {
    if (!isPlatformOperator(req.auth)) {
      const grant = delegatedGrantFor(req.auth);
      return page(req, reply, {
        mode: 'users', ...(await delegatedDirectory(req.auth, { query: req.query.q || '', page: req.query.page })),
        query: String(req.query.q || ''), delegated: { role: grant.role },
        sessions: await liveSessions(req.auth), reasons: REASON_CODES,
      });
    }
    return page(req, reply, {
      mode: 'users', ...(await userDirectory(req.auth, { query: req.query.q || '', page: req.query.page })),
      query: String(req.query.q || ''), sessions: await liveSessions(req.auth), reasons: REASON_CODES,
    });
  }));

  app.get('/platform-admin/users/:id', admin, secureConsole(async (req, reply) => {
    if (!isPlatformOperator(req.auth)) {
      const grant = delegatedGrantFor(req.auth);
      return page(req, reply, {
        mode: 'user', ...(await delegatedUserRecord(req.auth, req.params.id)),
        delegated: { role: grant.role },
        notice: String(req.query.notice || ''), error: String(req.query.error || ''),
        sessions: await liveSessions(req.auth), reasons: REASON_CODES,
      });
    }
    return page(req, reply, {
      mode: 'user', ...(await userRecord(req.auth, req.params.id)),
      notice: String(req.query.notice || ''), error: String(req.query.error || ''),
      sessions: await liveSessions(req.auth), reasons: REASON_CODES,
    });
  }));

  const stepUp = async (req) => (await checkSecondFactor(req.auth.user.id, String(req.body?.code || '').slice(0, 40))).ok;
  const actPage = (req, reply, userId, model) => wantsJson(req)
    ? reply.send(model)
    : page(req, reply, { mode: 'user', ...model, sessions: [], reasons: REASON_CODES });
  const actFail = (req, reply, userId, e) => {
    if (!e.crm) throw e;
    return wantsJson(req)
      ? reply.code(e.statusCode || 400).send({ error: e.message })
      : reply.redirect('/platform-admin/users/' + userId + '?error=' + encodeURIComponent(e.message), 303);
  };
  const backToUser = (req, reply, userId, text) => wantsJson(req)
    ? reply.send({ ok: true })
    : reply.redirect('/platform-admin/users/' + userId + '?notice=' + encodeURIComponent(text), 303);

  // Phase 5 dispatch: an operator runs the L3 service; a delegated actor
  // runs the scoped service in delegated.js. Same URLs, same step-up, same
  // response shapes — the authority behind them differs, and each service
  // enforces its own rails.
  app.post('/platform-admin/users/:id/reset', admin, secureConsole(async (req, reply) => {
    const userId = req.params.id;
    try {
      const mfaOk = await stepUp(req);
      const keepKeys = String(req.body?.keep_keys ?? '1') !== '0';
      if (!isPlatformOperator(req.auth)) {
        const out = await delegatedResetUser(req.auth, {
          userId, reasonCode: req.body?.reason_code, keepKeys, mfaOk,
        });
        const record = await delegatedUserRecord(req.auth, userId).catch(() => null);
        return actPage(req, reply, userId, {
          ...(record || {}), credential: out.credential, expires_at: out.expiresAt,
          notice: 'One-time password created. It is shown once, below — hand it over personally.',
        });
      }
      const out = await platformResetUser(req.auth, req.platformSession, {
        userId, reasonCode: req.body?.reason_code, keepKeys,
        mfaOk, confirmEmail: req.body?.confirm_email || '',
      });
      const record = await userRecord(req.auth, userId).catch(() => null);
      return actPage(req, reply, userId, {
        ...(record || {}), credential: out.credential, expires_at: out.expiresAt,
        notice: 'One-time password created. It is shown once, below — hand it over personally.',
      });
    } catch (e) { return actFail(req, reply, userId, e); }
  }));

  app.post('/platform-admin/users/:id/force-change', admin, secureConsole(async (req, reply) => {
    try {
      const args = { userId: req.params.id, reasonCode: req.body?.reason_code, mfaOk: await stepUp(req) };
      if (isPlatformOperator(req.auth)) await platformForceChangeUser(req.auth, req.platformSession, args);
      else await delegatedForceChangeUser(req.auth, args);
      return backToUser(req, reply, req.params.id, 'Password change is now required at next sign-in.');
    } catch (e) { return actFail(req, reply, req.params.id, e); }
  }));

  app.post('/platform-admin/users/:id/suspend', admin, secureConsole(async (req, reply) => {
    try {
      const args = { userId: req.params.id, reasonCode: req.body?.reason_code, mfaOk: await stepUp(req) };
      if (isPlatformOperator(req.auth)) await platformSuspendUser(req.auth, req.platformSession, args);
      else await delegatedSuspendUser(req.auth, args);
      return backToUser(req, reply, req.params.id, 'Person suspended. They cannot sign in until restored.');
    } catch (e) { return actFail(req, reply, req.params.id, e); }
  }));

  app.post('/platform-admin/users/:id/restore', admin, secureConsole(async (req, reply) => {
    try {
      const args = { userId: req.params.id, reasonCode: req.body?.reason_code, mfaOk: await stepUp(req) };
      if (isPlatformOperator(req.auth)) await platformRestoreUser(req.auth, req.platformSession, args);
      else await delegatedRestoreUser(req.auth, args);
      return backToUser(req, reply, req.params.id, 'Person restored. They can sign in again.');
    } catch (e) { return actFail(req, reply, req.params.id, e); }
  }));

  app.post('/platform-admin/users/:id/revoke-sessions', admin, secureConsole(async (req, reply) => {
    try {
      const args = { userId: req.params.id, reasonCode: req.body?.reason_code, mfaOk: await stepUp(req) };
      if (isPlatformOperator(req.auth)) await platformRevokeUserSessions(req.auth, req.platformSession, args);
      else await delegatedRevokeUserSessions(req.auth, args);
      return backToUser(req, reply, req.params.id, 'Sessions revoked. They must sign in again.');
    } catch (e) { return actFail(req, reply, req.params.id, e); }
  }));

  // Offboard's delete step is Super/owner-class (RBAC matrix): a delegated
  // role is refused here, and the refusal is audited like every other
  // lifecycle attempt.
  app.post('/platform-admin/users/:id/offboard', admin, secureConsole(async (req, reply) => {
    try {
      if (!isPlatformOperator(req.auth)) {
        const grant = delegatedGrantFor(req.auth);
        const { appendPlatformAudit } = await import('../platform-admin/audit.js');
        await appendPlatformAudit({
          adminUserId: req.auth.user.id, action: 'user.offboard',
          detail: { target_user_id: Number(req.params.id) || null, outcome: 'refused', reason: 'role-capability', actor_role: grant.role },
        }).catch(() => {});
        pfFail(403, 'Offboard is not available to delegated roles.');
      }
      await platformOffboardUser(req.auth, req.platformSession, {
        userId: req.params.id, reasonCode: req.body?.reason_code, mfaOk: await stepUp(req), confirmEmail: req.body?.confirm_email || '',
      });
      return backToUser(req, reply, req.params.id, 'Person offboarded: suspended, keys revoked, soft-deleted with a 20-day restore window.');
    } catch (e) { return actFail(req, reply, req.params.id, e); }
  }));

  app.post('/platform-admin/sessions', admin, secureConsole(async (req, reply) => {
    const level = Number(req.body?.level);
    if (!isPlatformOperator(req.auth)) {
      // Delegated actors (Phase 5): L1 only, User Admin role only, assigned
      // set only — enforced in startDelegatedSession. L2/L3 refuse here.
      if (level !== 1) pfFail(403, 'Delegated roles can open read-only (L1) sessions only.');
      const session = await startDelegatedSession(req.auth, {
        targetWorkspaceId: req.body?.target_workspace_id,
        reasonCode: req.body?.reason_code, reasonNote: req.body?.reason_note,
        ip: req.ip, userAgent: req.headers['user-agent'],
      });
      setPlatformCookie(reply, session);
      return wantsJson(req) ? reply.send({ ok: true, session_id: session.id, level: session.level, expires_at: session.expires_at })
        : reply.redirect('/platform-admin/tenants/' + session.target_workspace_id, 303);
    }
    let mfaOk = false;
    if (level === 3) mfaOk = (await checkSecondFactor(req.auth.user.id, String(req.body?.code || '').slice(0, 40))).ok;
    const session = await startSession(req.auth, {
      level, targetWorkspaceId: req.body?.target_workspace_id,
      reasonCode: req.body?.reason_code, reasonNote: req.body?.reason_note,
      mfaOk, confirmName: req.body?.confirm_workspace_name || null,
      ip: req.ip, userAgent: req.headers['user-agent'],
    });
    setPlatformCookie(reply, session);
    return wantsJson(req) ? reply.send({ ok: true, session_id: session.id, level: session.level, expires_at: session.expires_at })
      : reply.redirect('/platform-admin/tenants/' + session.target_workspace_id, 303);
  }));

  app.post('/platform-admin/sessions/from-grant', admin, secure(async (req, reply) => {
    const session = await startAssistedSession(req.auth, {
      targetWorkspaceId: req.body?.target_workspace_id,
      reasonCode: req.body?.reason_code, reasonNote: req.body?.reason_note,
      ip: req.ip, userAgent: req.headers['user-agent'],
    });
    setPlatformCookie(reply, session);
    return wantsJson(req) ? reply.send({ ok: true, session_id: session.id, level: 2, expires_at: session.expires_at })
      : reply.redirect('/platform-admin/tenants/' + session.target_workspace_id, 303);
  }));

  // Ending a session is ownership-checked in endSession (the row must
  // belong to the caller), so a delegated actor can exit their own L1 here —
  // and the L1 write wall explicitly lets this path through.
  app.post('/platform-admin/sessions/:id/end', admin, secureConsole(async (req, reply) => {
    await endSession(req.auth, req.params.id, reply);
    return wantsJson(req) ? reply.send({ ok: true }) : reply.redirect('/platform-admin', 303);
  }));

  app.post('/platform-admin/sessions/:id/tier3-confirm', admin, secure(async (req, reply) => {
    const s = req.platformSession;
    if (!s || Number(s.id) !== Number(req.params.id) || Number(s.level) !== 3) {
      return reply.code(403).send(wantsJson(req) ? { error: 'Tier 3 confirmation requires the live break-glass session.' } : 'Tier 3 confirmation requires the live break-glass session.');
    }
    const { appendPlatformAudit } = await import('../platform-admin/audit.js');
    await appendPlatformAudit({
      sessionId: s.id, adminUserId: req.auth.user.id, targetWorkspaceId: s.target_workspace_id,
      action: 'tier3.confirm', detail: { kind: String(req.body?.kind || '').slice(0, 40), note: String(req.body?.note || '').slice(0, 200) },
    });
    return reply.send({ ok: true });
  }));

  app.post('/platform-admin/kill-switch', admin, secure(async (req, reply) => {
    const ok = (await checkSecondFactor(req.auth.user.id, String(req.body?.code || '').slice(0, 40))).ok;
    if (!ok) return reply.code(403).send(wantsJson(req) ? { error: 'Kill switch requires a fresh two-factor challenge.' } : 'Kill switch requires a fresh two-factor challenge.');
    const epoch = await bumpKillSwitch(req.auth);
    return wantsJson(req) ? reply.send({ ok: true, epoch }) : reply.redirect('/platform-admin', 303);
  }));

  app.get('/platform-admin/audit', admin, secureConsole(async (req, reply) => {
    if (!isPlatformOperator(req.auth)) {
      const grant = delegatedGrantFor(req.auth);
      return page(req, reply, {
        mode: 'audit',
        audit: await delegatedAuditList(req.auth, {
          targetWorkspaceId: req.query.workspace_id ? Number(req.query.workspace_id) : null,
          before: req.query.before ? Number(req.query.before) : null,
        }),
        delegated: { role: grant.role },
        sessions: await liveSessions(req.auth), reasons: REASON_CODES,
      });
    }
    return page(req, reply, {
      mode: 'audit',
      audit: await listPlatformAudit({
        targetWorkspaceId: req.query.workspace_id ? Number(req.query.workspace_id) : null,
        before: req.query.before ? Number(req.query.before) : null,
      }),
      sessions: await liveSessions(req.auth), reasons: REASON_CODES,
    });
  }));

  app.get('/platform-admin/audit/verify', admin, secure(async (req, reply) => reply.send(await verifyPlatformAuditChain())));

  // Owner-visible slice: a tenant owner sees platform visits into THEIR workspace only.
  // Normal tenant auth (not operator-gated); the query is pinned to req.auth.workspace.
  app.get('/platform-admin/tenant-view/audit', { config: { permission: 'admin' } }, async (req, reply) => {
    if (!config.platformAdmin) return reply.code(404).send('Not found');
    if (!req.auth || req.auth.kind !== 'session') return reply.code(403).send('Sign in required.');
    const rows = await q(
      `SELECT a.id, a.action, a.detail, a.created_at, s.level, s.reason_code
       FROM platform_audit_log a LEFT JOIN platform_sessions s ON s.id = a.session_id
       WHERE a.target_workspace_id = ? ORDER BY a.id DESC LIMIT 100`, [req.auth.workspace.id]);
    return wantsJson(req) ? reply.send({ visits: rows }) : reply.send(rows);
  });
}
