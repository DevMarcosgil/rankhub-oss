// Loads DataForSEO's published locations CSV into dfs_locations (the cache the Position Tracking location picker searches).
// Free, no API call: download the file named on https://docs.dataforseo.com/v3/serp/google/locations/ (cdn.dataforseo.com/v3/
// locations/locations_serp_google_YYYY_MM_DD.csv) and run:
//   node scripts/import-dfs-locations.mjs <file.csv> [google|bing] [US]
// Only rows of the given country (default US) are stored. Idempotent: a rerun updates the rows in place.
import { readFileSync } from 'node:fs';
import { parseLocationsCsv, saveRows } from '../src/data/location-list.js';
import { getPool } from '../src/db.js';

const [file, engine = 'google', country = 'US'] = process.argv.slice(2);
if (!file || !['google', 'bing'].includes(engine)) { console.error('usage: node scripts/import-dfs-locations.mjs <file.csv> [google|bing] [US]'); process.exit(2); }
const rows = parseLocationsCsv(readFileSync(file, 'utf8')).filter((r) => r.iso === String(country).toUpperCase());
if (!rows.length) { console.error(`no rows for country ${country}`); process.exit(1); }
const n = await saveRows(engine, rows);
console.log(`stored ${n} ${engine} locations for ${country}`);
await getPool().end();
