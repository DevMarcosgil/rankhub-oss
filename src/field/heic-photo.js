// Decode in a short-lived process so a slow or malformed phone image cannot block the web server.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./heic-worker.js', import.meta.url));
const maxInputBytes = 25 * 1024 * 1024;
let tail = Promise.resolve();
let waiting = 0;
export function heicJpeg(bytes, edge = 2400) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > maxInputBytes ||
      bytes.toString('ascii', 4, 8) !== 'ftyp' || !Number.isInteger(edge) || edge < 1 || edge > 2400 || waiting >= 8) return Promise.resolve(null);
  waiting++;
  const result = tail.then(() => new Promise(resolve => {
    const child = execFile(process.execPath, ['--max-old-space-size=192', worker, String(edge)], {
      encoding: 'buffer', timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout) => resolve(err || !stdout?.length ? null : stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  })).finally(() => { waiting--; });
  tail = result.then(() => {}, () => {});
  return result;
}
