import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { inspectTarget } from '../src/platform/domain-readback.js';
export { inspectTarget };
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await inspectTarget(process.argv[2], Number(process.argv[3])))); }
  catch { console.error('Target verification failed. Keep transfers off.'); process.exitCode = 1; }
}
