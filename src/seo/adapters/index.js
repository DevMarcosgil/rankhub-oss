/**
 * Pluggable Site Adapter Registry for RankHub SEO Fix Engine (Wave 2).
 */
import { createWordPressRestAdapter } from './wordpress-rest.js';

export function createStaticExportAdapter() {
  return {
    type: 'static_export',
    async testConnection(connection) {
      return { ok: true, status: 200, site_url: connection?.site_url || '', mode: 'export_only' };
    },
    previewAction(action) {
      return {
        adapter: 'static_export',
        mode: 'dry_run',
        action_type: action?.action_type || 'unknown',
        export_ready: true,
        payload: action,
      };
    },
    async applyAction(action) {
      return {
        ok: true,
        applied: false,
        mode: 'export_bundle',
        note: 'Static export adapter produces downloadable artifacts; no live remote write executed.',
        payload: action,
      };
    },
  };
}

export function createGbpDraftAdapter() {
  return {
    type: 'gbp_draft',
    async testConnection() {
      return { ok: true, status: 200, mode: 'draft_only' };
    },
    previewAction(action) {
      return {
        adapter: 'gbp_draft',
        mode: 'dry_run',
        action_type: action?.action_type || 'gbp_post',
        payload: {
          summary: String(action?.summary || '').slice(0, 1500),
          call_to_action: action?.call_to_action || 'CALL',
          city: action?.city || '',
          service_slug: action?.service_slug || '',
        },
        live_push_allowed: false,
      };
    },
    async applyAction(action) {
      return {
        ok: true,
        applied: false,
        mode: 'draft_only',
        note: 'GBP posts stay draft-only for 1-tap operator review.',
        payload: this.previewAction(action).payload,
      };
    },
  };
}

export function listAdapters() {
  return ['wordpress_rest', 'static_export', 'gbp_draft'];
}

export function getAdapter(type = 'wordpress_rest', deps = {}) {
  switch (String(type || 'wordpress_rest')) {
    case 'wordpress_rest':
      return createWordPressRestAdapter(deps);
    case 'static_export':
      return createStaticExportAdapter();
    case 'gbp_draft':
      return createGbpDraftAdapter();
    default:
      throw new Error(`unknown_seo_adapter:${type}`);
  }
}
