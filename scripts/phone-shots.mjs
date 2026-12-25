// scripts/phone-shots.mjs - phone-width screenshots and a horizontal-overflow sweep against a running RankHub server.
// Drives headless Chrome over the DevTools protocol (scripts/lib/cdp-phone.mjs; no npm dependency), so pages run with
// their real cookies and JavaScript, unlike scripts/shot.mjs which screenshots saved HTML at desktop width.
//
//   node scripts/phone-shots.mjs shots <baseUrl> <outDir> <seed.json> [path ...]
//   node scripts/phone-shots.mjs sweep <baseUrl> <outFile.json> <seed.json>     (every tool page in src/ia.js)
//
// seed.json = { userId, workspaceId, projectId } for a seeded workspace; SESSION_SECRET must match the server's.
// Viewport 390x844 (SHOT_W / SHOT_H), touch on. Shots use mobile emulation (SHOT_MOBILE=0 turns it off); the sweep
// never does, so an overflowing page cannot hide behind Chrome's zoom-to-fit. SHOT_EVAL runs an extra expression
// before each shot (e.g. open the More sheet) and stores its value in the report. On Git Bash set MSYS_NO_PATHCONV=1
// so /paths are not rewritten. Output PNGs are never committed (they can show customer data).
import fs from 'node:fs';
import path from 'node:path';
import { signSession } from '../src/auth.js';
import { TOOLKITS, toolPath } from '../src/ia.js';
import { launchPhone } from './lib/cdp-phone.mjs';

const W = Number(process.env.SHOT_W || 390); const H = Number(process.env.SHOT_H || 844);
const [mode, base, out, seedFile, ...extra] = process.argv.slice(2);
if (!['shots', 'sweep'].includes(mode) || !base || !out || !seedFile) { console.error('usage: phone-shots.mjs shots|sweep <baseUrl> <out> <seed.json> [paths]'); process.exit(2); }
const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
const token = signSession({ uid: seed.userId, wid: seed.workspaceId, sv: 0, exp: Date.now() + 3 * 3600000 });
const phone = await launchPhone({ width: W, height: H, mobile: mode === 'shots' && process.env.SHOT_MOBILE !== '0' });
if (!phone) { console.error('Chrome not found (set CHROME)'); process.exit(1); }
await phone.setCookies(base, { rh_session: token, rh_project: seed.projectId });
const settle = Number(process.env.SHOT_SETTLE || 900);
async function open(p) {
  const info = await phone.open(base + p, settle);
  if (process.env.SHOT_EVAL) { info.eval = await phone.evaluate(process.env.SHOT_EVAL); await new Promise((r) => setTimeout(r, 400)); }
  return info;
}

if (mode === 'shots') {
  fs.mkdirSync(out, { recursive: true });
  const report = [];
  for (const p of extra) {
    const info = await open(p);
    const name = p.replace(/^\//, '').replace(/[/?&=]+/g, '_') + '.png';
    fs.writeFileSync(path.join(out, name), await phone.screenshot());
    report.push({ ...info, file: name });
    console.log(`shot ${p} -> ${name} (scrollWidth ${info.sw}/${info.vw}, mainTop ${info.mainTop})`);
  }
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
} else {
  const pages = [];
  for (const tk of TOOLKITS) for (const s of tk.sections) for (const t of s.tools) pages.push(toolPath(tk.key, t.slug));
  const results = [];
  for (const p of pages) {
    let info; try { info = await open(p); } catch (e) { info = { path: p, error: e.message }; }
    results.push(info);
    if (info.overflow) console.log(`OVERFLOW ${p} ${info.sw}px  ${info.offenders.map((o) => o.sel + '@' + o.right).join(' | ')}`);
  }
  fs.writeFileSync(out, JSON.stringify({ viewport: W, checked: results.length, overflowing: results.filter((r) => r.overflow).length, results }, null, 2));
  console.log(`checked ${results.length}, overflowing ${results.filter((r) => r.overflow).length}`);
}
await phone.close();
