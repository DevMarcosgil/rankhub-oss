import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchJobsByGeofence } from '../src/cam/geo.js';
import { renderAnnotationsSvg } from '../src/cam/annotations.js';
import { clusterPhotosForMap } from '../src/cam/map-cluster.js';
import { createStandaloneServer } from '../src/cam/standalone-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

test('audit: MariaDB 10.6+/12 DDL guardrails on migrations 734-735', () => {
  const sqlFiles = ['734_companycam_pro_core.sql', '735_companycam_pro_reports_offline.sql'].map((f) => path.join(ROOT, 'migrations', f));
  for (const file of sqlFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!/\bDROP\s+TABLE\b/i.test(content));
    assert.ok(!/DEFAULT\s+CHARSET/i.test(content));
    assert.ok(!/\bCOLLATE\b/i.test(content));
    assert.ok(/ENGINE=InnoDB;/i.test(content));
  }
});

test('audit: Strict CSP and /static/ paths on CompanyCam Pro views & assets', () => {
  const ejs = fs.readFileSync(path.join(ROOT, 'views/cam/index.ejs'), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(ejs));
  assert.ok(!/\bon(click|change|input|submit|load)=/i.test(ejs));
  assert.ok(!/['"]\/public\//.test(ejs));
});

test('stress: 1,000-job geofence match, 500-photo map cluster, and 100-layer SVG under 250ms', () => {
  const t0 = performance.now();
  const jobs = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, name: `Job ${i + 1}`, lat: 37.5 + (i % 50) * 0.01, lng: -83.7 - Math.floor(i / 50) * 0.01, radius_m: 150 }));
  assert.equal(matchJobsByGeofence({ lat: 37.5001, lng: -83.7001 }, jobs).auto_job.job_id, 1);
  const photos = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, job_id: (i % 20) + 1, lat: 37.55 + (i % 25) * 0.002, lng: -83.72 + Math.floor(i / 25) * 0.002 }));
  assert.equal(clusterPhotosForMap(photos, { zoom: 12 }).total_photos, 500);
  const layers = Array.from({ length: 100 }, () => ({ type: 'arrow', x1: 0.1, y1: 0.1, x2: 0.8, y2: 0.8, color: '#EF4444' }));
  assert.ok(renderAnnotationsSvg(layers).length > 2000);
  assert.ok(performance.now() - t0 < 250);
});

test('http-e2e: standalone server serves strict-CSP /cam shell and live CSRF-gated API', async () => {
  const { server, csrfToken } = createStandaloneServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const htmlRes = await fetch(`${base}/cam`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-security-policy')?.includes("script-src 'self'"));
    const feedJson = await (await fetch(`${base}/api/cam/feed`)).json();
    assert.equal(feedJson.ok, true);
    const aiRes = await fetch(`${base}/api/cam/photos/${feedJson.photos[0].id}/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: '{}' });
    assert.equal(aiRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
