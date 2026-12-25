// src/ios/build5-release-kit.js — iOS Build 5+ Release Kit (pro.centraltree.rankhub)
// Generates verified Apple App Site Association (AASA) JSON for Universal Links
// and Build 5 Codemagic/Xcode release metadata.

export function buildAppleAppSiteAssociation({ teamId = 'TEAM_ID_PENDING', bundleId = 'pro.centraltree.rankhub' } = {}) {
  return {
    applinks: {
      apps: [],
      details: [
        {
          appID: `${teamId}.${bundleId}`,
          paths: ['/field/*', '/ros/*', '/books/*', '/pm/*', '/settings', '/api/ios/*'],
        },
      ],
    },
    webcredentials: {
      apps: [`${teamId}.${bundleId}`],
    },
  };
}

export function buildIosBuild5ReleaseSpec({ teamId = 'TEAM_ID_PENDING' } = {}) {
  return {
    bundle_id: 'pro.centraltree.rankhub',
    marketing_version: '0.2.0',
    build_number: 5,
    min_ios_version: '16.0',
    associated_domains: ['applinks:ops.example.com', 'applinks:verticalagent.app'],
    required_capabilities: ['Push Notifications', 'Associated Domains', 'Camera', 'Photo Library Add Only'],
    synced_web_features: [
      'ROS App Shelf (#763)',
      '55-Year-Old Eyes UX Pack (#770)',
      'JN-140 Photo Upload Quality Presets (639/640)',
      'Offline Photo Queue Retry Policy',
    ],
    aasa: buildAppleAppSiteAssociation({ teamId }),
  };
}
