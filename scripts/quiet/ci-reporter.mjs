// Keep large Actions runs readable without changing Node's test selection or exit status.
import { relative } from 'node:path';
import { tap, spec } from 'node:test/reporters';

function brief(value, limit) {
  const line = String(value).replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit) + '…' : line;
}

async function* compact(source) {
  let passed = 0;
  for await (const { type, data } of source) {
    if (type === 'test:fail' || (type === 'test:pass' && (data.skip || data.todo))) {
      const error = data.details?.error;
      const cause = error?.cause ?? error;
      const where = data.file ? relative(process.cwd(), data.file) : 'unknown file';
      const status = type === 'test:fail' ? 'FAIL' : data.skip ? 'SKIP' : 'TODO';
      const reason = cause?.message ?? cause ?? data.skip ?? data.todo ?? '';
      yield `${status} ${where}:${data.line ?? '?'} ${brief(data.name, 110)} | ${brief(reason, 220)}\n`;
    } else if (type === 'test:pass' && ++passed % 500 === 0) {
      yield `# ${passed} passed so far\n`;
    } else if (type === 'test:diagnostic') {
      yield `# ${brief(data.message, 240)}\n`;
    } else if (type === 'test:stderr' && /Error|Warning|Exception/.test(data.message)) {
      yield `# stderr: ${brief(data.message, 240)}\n`;
    }
  }
}

export default process.env.GITHUB_ACTIONS === 'true' ? compact : (process.stdout.isTTY ? spec : tap);
