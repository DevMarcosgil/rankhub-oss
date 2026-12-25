/**
 * WordPress REST API v2 Adapter for RankHub SEO Fix Engine (Wave 2).
 *
 * Design Laws enforced:
 * - Ship Dark: live writes require BOTH env.SEO_WP_PUSH_ENABLED === '1'
 *   AND connection.push_enabled === 1 AND mode === 'apply'.
 * - Rollback-first: captures current remote state before mutating.
 * - Draft-safe: new job logs default to WordPress 'draft' status.
 */

function normalizeBaseUrl(siteUrl) {
  return String(siteUrl || '').trim().replace(/\/+$/, '');
}

function buildAuthHeaders(connection) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (connection && connection.auth_token) {
    headers.Authorization = connection.auth_token.startsWith('Basic ') || connection.auth_token.startsWith('Bearer ')
      ? connection.auth_token
      : `Basic ${connection.auth_token}`;
  }
  return headers;
}

export function isLivePushAllowed(connection, env = process.env) {
  const envFlag = String(env?.SEO_WP_PUSH_ENABLED ?? '0') === '1';
  const connFlag = Number(connection?.push_enabled ?? 0) === 1;
  return envFlag && connFlag;
}

export function createWordPressRestAdapter({ fetchImpl = globalThis.fetch, env = process.env } = {}) {
  async function testConnection(connection) {
    const base = normalizeBaseUrl(connection?.site_url);
    if (!base) {
      return { ok: false, status: 0, error: 'missing_site_url' };
    }
    const res = await fetchImpl(`${base}/wp-json/wp/v2/users/me`, {
      method: 'GET',
      headers: buildAuthHeaders(connection),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: `wp_auth_http_${res.status}` };
    }
    const body = await res.json().catch(() => ({}));
    return {
      ok: true,
      status: res.status,
      user_name: body.name || body.slug || null,
      site_url: base,
    };
  }

  function previewAction(action, connection) {
    const base = normalizeBaseUrl(connection?.site_url);
    const kind = String(action?.action_type || '');
    const targetId = action?.target_id || null;

    if (kind === 'upsert_page' || kind === 'upsert_post') {
      const resource = kind === 'upsert_post' ? 'posts' : 'pages';
      const endpoint = targetId
        ? `${base}/wp-json/wp/v2/${resource}/${targetId}`
        : `${base}/wp-json/wp/v2/${resource}`;
      const requestedStatus = action?.is_job_log ? 'draft' : (action?.status || 'draft');
      return {
        adapter: 'wordpress_rest',
        mode: 'dry_run',
        method: 'POST',
        endpoint,
        payload: {
          title: action.title || '',
          slug: action.slug || undefined,
          status: requestedStatus,
          content: action.content || '',
          meta: action.meta || {},
        },
        live_push_allowed: isLivePushAllowed(connection, env),
      };
    }

    if (kind === 'update_title_meta') {
      const resource = action?.resource_type === 'post' ? 'posts' : 'pages';
      return {
        adapter: 'wordpress_rest',
        mode: 'dry_run',
        method: 'POST',
        endpoint: `${base}/wp-json/wp/v2/${resource}/${targetId}`,
        payload: {
          meta: {
            rank_math_title: action.seo_title || '',
            rank_math_description: action.meta_description || '',
            ...(action.canonical_url ? { rank_math_canonical_url: action.canonical_url } : {}),
          },
        },
        live_push_allowed: isLivePushAllowed(connection, env),
      };
    }

    if (kind === 'update_media_alt') {
      return {
        adapter: 'wordpress_rest',
        mode: 'dry_run',
        method: 'POST',
        endpoint: `${base}/wp-json/wp/v2/media/${targetId}`,
        payload: {
          alt_text: action.alt_text || '',
        },
        live_push_allowed: isLivePushAllowed(connection, env),
      };
    }

    return {
      adapter: 'wordpress_rest',
      mode: 'dry_run',
      unsupported: true,
      action_type: kind,
      live_push_allowed: isLivePushAllowed(connection, env),
    };
  }

  async function captureRollbackSnapshot(preview, connection) {
    if (!preview.endpoint || !/\/\d+$/.test(preview.endpoint)) {
      return null;
    }
    const res = await fetchImpl(preview.endpoint, {
      method: 'GET',
      headers: buildAuthHeaders(connection),
    });
    if (!res.ok) return null;
    const before = await res.json().catch(() => null);
    if (!before) return null;
    return {
      captured_at: new Date().toISOString(),
      endpoint: preview.endpoint,
      previous: {
        title: before.title?.raw || before.title?.rendered || null,
        status: before.status || null,
        content: before.content?.raw || before.content?.rendered || null,
        alt_text: before.alt_text ?? null,
        meta: before.meta || null,
      },
    };
  }

  async function applyAction(action, connection, { mode = 'dry_run' } = {}) {
    const preview = previewAction(action, connection);
    if (preview.unsupported) {
      return { ok: false, applied: false, error: `unsupported_action_${preview.action_type}`, preview };
    }
    if (mode !== 'apply') {
      return { ok: true, applied: false, mode: 'dry_run', preview };
    }
    if (!isLivePushAllowed(connection, env)) {
      return {
        ok: false,
        applied: false,
        mode: 'blocked_ship_dark',
        error: 'ship_dark_push_disabled',
        preview,
      };
    }

    const rollbackSnapshot = Number(connection?.rollback_enabled ?? 1) === 1
      ? await captureRollbackSnapshot(preview, connection)
      : null;

    const res = await fetchImpl(preview.endpoint, {
      method: preview.method,
      headers: buildAuthHeaders(connection),
      body: JSON.stringify(preview.payload),
    });

    if (!res.ok) {
      return {
        ok: false,
        applied: false,
        status: res.status,
        error: `wp_apply_http_${res.status}`,
        rollback_snapshot: rollbackSnapshot,
      };
    }

    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      applied: true,
      mode: 'apply',
      status: res.status,
      external_id: data.id ? String(data.id) : null,
      external_url: data.link || null,
      rollback_snapshot: rollbackSnapshot,
    };
  }

  async function rollbackAction(snapshot, connection) {
    if (!snapshot?.endpoint || !snapshot?.previous) {
      return { ok: false, error: 'invalid_rollback_snapshot' };
    }
    if (!isLivePushAllowed(connection, env)) {
      return { ok: false, error: 'ship_dark_push_disabled' };
    }
    const payload = {};
    if (snapshot.previous.title !== null) payload.title = snapshot.previous.title;
    if (snapshot.previous.status !== null) payload.status = snapshot.previous.status;
    if (snapshot.previous.content !== null) payload.content = snapshot.previous.content;
    if (snapshot.previous.alt_text !== null) payload.alt_text = snapshot.previous.alt_text;
    if (snapshot.previous.meta !== null) payload.meta = snapshot.previous.meta;

    const res = await fetchImpl(snapshot.endpoint, {
      method: 'POST',
      headers: buildAuthHeaders(connection),
      body: JSON.stringify(payload),
    });
    return { ok: res.ok, status: res.status, endpoint: snapshot.endpoint };
  }

  return {
    type: 'wordpress_rest',
    testConnection,
    previewAction,
    applyAction,
    rollbackAction,
  };
}
