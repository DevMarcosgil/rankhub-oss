/**
 * Public iOS App Store legal & support pages: GET /privacy and GET /support.
 * Adapted from the ROS Apple pack v2 (2026-12-06) with the pack's registry
 * coupling removed: the pack's version imported src/ui/ros-routes.js (the
 * competing screen registry the owner did not adopt) and served it at
 * /api/v1/ros/navigation. Neither ships here - the App Library
 * (src/ui/app-registry.js) stays the single registry. These two pages are
 * public (src/security.js PUBLIC set) so Apple App Store Review can reach
 * them without a session. Copy is the pack's, verbatim.
 */

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderAppleLegalPage({ title, subtitle, sections, supportEmail, brandName = 'HarnessBiz' }) {
  const bodyHtml = sections
    .map(
      (sec) => `
      <section class="ros-card" style="margin-bottom:16px;">
        <h2 style="margin:0 0 8px;font-size:17px;font-weight:600;">${esc(sec.heading)}</h2>
        <p style="margin:0;color:var(--ros-ink-secondary);line-height:1.55;">${esc(sec.body)}</p>
      </section>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>${esc(title)} — ${esc(brandName)}</title>
  <link rel="stylesheet" href="/static/ros-apple.css" />
  <style>body{margin:0;font-family:var(--ros-font-sans);background:var(--ros-bg);color:var(--ros-ink);-webkit-font-smoothing:antialiased;}</style>
</head>
<body>
  <main style="max-width:760px;margin:0 auto;padding:40px 20px 64px;">
    <p class="ros-chip ros-chip-accent" style="margin-bottom:12px;">${esc(brandName)}</p>
    <h1 style="margin:0 0 8px;font-family:var(--ros-font-display);font-size:32px;letter-spacing:-0.02em;">${esc(title)}</h1>
    <p style="margin:0 0 28px;color:var(--ros-muted);font-size:15px;">${esc(subtitle)}</p>
    ${bodyHtml}
    <footer style="margin-top:28px;font-size:13px;color:var(--ros-muted);">
      Support: <a href="mailto:${esc(supportEmail)}" style="color:var(--ros-accent);">${esc(supportEmail)}</a> · Central Kentucky.
    </footer>
  </main>
</body>
</html>`;
}

export default function iosPublicRoutes(app, options = {}) {
  const supportEmail = options.supportEmail || process.env.IOS_SUPPORT_EMAIL || 'support@verticalagent.app';
  const supportPhone = options.supportPhone || '(555) 010-0100';

  app.get('/privacy', async (_req, reply) => {
    const html = renderAppleLegalPage({
      title: 'Privacy Policy',
      subtitle: 'Effective December 6, 2026 · Support access disclosure added December 20, 2026 · HarnessBiz iOS App (pro.centraltree.rankhub)',
      supportEmail,
      sections: [
        {
          heading: '1. Data We Collect',
          body: 'HarnessBiz collects only the workspace account details, job records, field photos, and optional Apple Push Notification (APNs) device tokens needed to operate your field service, CRM, and project workspace.'
        },
        {
          heading: '2. How We Use Information',
          body: 'We use your data exclusively to sync jobs, crew schedules, estimates, and opt-in push alerts (lead_new, job_assigned, bid_won, photo_recap, rank_score). We never sell your data or share it with third-party ad networks.'
        },
        {
          heading: '3. Camera, Photos & Location',
          body: 'Camera and Photo Library access are used solely when you capture or upload job-site documentation. Public share galleries strip EXIF GPS metadata before download.'
        },
        {
          heading: '4. Account Deletion & Data Rights',
          body: `You may delete your account and associated device tokens at any time directly inside the app under Settings → Account Delete, or by emailing ${supportEmail}.`
        },
        {
          heading: '5. Platform Support Access',
          body: 'To operate, secure, and troubleshoot the service, authorized platform personnel may access a customer workspace through a controlled support session. Access is limited to the minimum necessary, is time-boxed, requires a recorded reason, and is logged in an append-only audit record the person accessing the workspace cannot alter. Read-only sessions cannot change customer data. Changes are made only with the customer\'s authorization, except in a documented break-glass situation (for example, an account that cannot be recovered any other way), which requires multi-factor re-authentication, expires automatically within 30 minutes, and is separately confirmed before any message is sent, payment is made, or data is deleted. Support sessions are visibly bannered while active, act under a support identity — never under the customer\'s own identity — and never expose customer passwords, API keys, or other secrets. Customers are notified of support access: entries appear in the workspace security/activity record, and break-glass entry and exit trigger an immediate email to the workspace owner. Platform personnel do not export customer data through support access.'
        }
      ]
    });
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/support', async (_req, reply) => {
    const html = renderAppleLegalPage({
      title: 'Support & Help Center',
      subtitle: 'HarnessBiz iOS & HarnessBiz Web Workspace',
      supportEmail,
      sections: [
        {
          heading: 'Contact Support',
          body: `Email ${supportEmail} or call ${supportPhone} (Mon–Fri, 8:00 AM–6:00 PM ET) for workspace sign-in, TestFlight beta access, or billing questions.`
        },
        {
          heading: 'Push Notifications & Device Pairing',
          body: 'Open Account → Devices in the app to verify APNs registration and choose which alert categories are enabled for your workspace.'
        },
        {
          heading: 'App Review & Demo Access',
          body: 'Authorized evaluators can sign into the isolated RankHub Demo Roofing workspace using the credentials provided in App Store Connect.'
        }
      ]
    });
    return reply.type('text/html; charset=utf-8').send(html);
  });
}
