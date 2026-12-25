#!/usr/bin/env node
// Seeds the App Review demo workspace (docs/mobile/REVIEW-NOTES.md). Usage: node scripts/seed-demo-workspace.mjs --email <owner email> [--allow-production]
// Prints the owner and crew logins ONCE; put them in App Store Connect > App Review Information, nowhere else.
import { seedDemo } from '../src/demo-seed.js';
import { migrate, closePool } from '../src/db.js';
const args = process.argv.slice(2);
const email = args[args.indexOf('--email') + 1];
if (!email || args.indexOf('--email') < 0) { console.error('usage: --email <owner email> [--allow-production]'); process.exit(2); }
await migrate();
try {
  const r = await seedDemo({ email, allowProduction: args.includes('--allow-production') });
  console.log(`Demo workspace ${r.workspaceId}, project ${r.projectId}\nowner ${r.ownerEmail} / ${r.password}\ncrew  ${r.crewEmail} / ${r.crewPassword}`);
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { await closePool(); }
