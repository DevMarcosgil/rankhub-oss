// src/ios/build5-manifest.js — Track 5: iOS Build 5+ Sync (`pro.centraltree.rankhub` / `verticalagent.app`)
// Syncs native shell bootstrap with ROS App Shelf (#763), 55yo UX fixes (#770),
// JN-140 upload quality presets (639/640), and verticalagent.app cutover readiness.

export const IOS_BUILD5_CONFIG = Object.freeze({
  version: '0.2.0',
  build_number: 5,
  bundle_id: 'pro.centraltree.rankhub',
  primary_origin: 'https://ops.example.com',
  cutover_origin: 'https://verticalagent.app',
  min_ios_version: '16.0',
  ship_dark_outbound_off: true,
});

export const IOS_UPLOAD_PROFILES = Object.freeze({
  original: { preset: 'original', max_dimension_px: 4096, jpeg_quality: 0.95, strip_gps_on_share: true },
  high: { preset: 'high', max_dimension_px: 2560, jpeg_quality: 0.85, strip_gps_on_share: true },
  balanced: { preset: 'balanced', max_dimension_px: 1920, jpeg_quality: 0.78, strip_gps_on_share: true },
  compact: { preset: 'compact', max_dimension_px: 1280, jpeg_quality: 0.70, strip_gps_on_share: true },
});

export function resolveIosUploadCompression(preset = 'high', { stripGpsOnShare = true } = {}) {
  const key = String(preset || 'high').trim().toLowerCase();
  const base = IOS_UPLOAD_PROFILES[key] || IOS_UPLOAD_PROFILES.high;
  return { ...base, strip_gps_on_share: Boolean(stripGpsOnShare) };
}

export function buildIosRuntimeBootstrap({
  qualityPreset = 'high',
  stripGpsOnShare = true,
  useVerticalAgentDomain = false,
  appShelfEnabled = true,
  ux55yoEnabled = true,
} = {}) {
  return {
    ...IOS_BUILD5_CONFIG,
    active_origin: useVerticalAgentDomain ? IOS_BUILD5_CONFIG.cutover_origin : IOS_BUILD5_CONFIG.primary_origin,
    features: {
      ros_app_shelf: Boolean(appShelfEnabled),
      ux_55yo_fixes: Boolean(ux55yoEnabled),
      offline_photo_queue: true,
      outbound_send_enabled: false,
    },
    upload_compression: resolveIosUploadCompression(qualityPreset, { stripGpsOnShare }),
    offline_retry_policy: {
      max_attempts: 5,
      backoff_seconds: [15, 60, 300, 900, 3600],
      wifi_only_for_original: true,
    },
  };
}
