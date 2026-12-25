// src/field/storage-marker.js — proves whether FILE_STORAGE_DIR survives a redeploy. At boot the server writes
// <dir>/.storage-marker with the first boot time if it is missing and logs one line. After a redeploy the line reads
// "storage marker kept since <time>" when the folder survived, or "storage marker NEW" when it was wiped. Imagery tiles
// and measure PDFs rebuild on demand, but they live only here, so this line is the evidence that the folder persists.
import fs from 'node:fs';
import path from 'node:path';

export function checkStorageMarker(dir, now = new Date()) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '.storage-marker');
    if (fs.existsSync(file)) {
      const since = fs.readFileSync(file, 'utf8').trim();
      return { kept: true, since, message: `storage marker kept since ${since}` };
    }
    const stamp = now.toISOString();
    fs.writeFileSync(file, stamp + '\n');
    return { kept: false, since: stamp, message: `storage marker NEW (written ${stamp}; a redeploy that shows NEW again wiped FILE_STORAGE_DIR)` };
  } catch (e) {
    return { kept: false, since: null, message: `storage marker unavailable: ${e.code || e.message}` };
  }
}
