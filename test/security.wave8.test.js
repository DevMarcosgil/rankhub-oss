import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  stripDangerousKeys,
  pickAllowedFields,
  safeJsonParse,
  resolveSandboxedPath,
} from '../src/security/input-and-fs-guard.js';
import { scanRepository } from '../scripts/security-preflight.mjs';

test('stripDangerousKeys, pickAllowedFields, and safeJsonParse block prototype pollution and mass assignment', () => {
  const payload = '{"name":"Alice","role":"owner","__proto__":{"isAdmin":true},"nested":{"constructor":{"x":1}}}';
  const parsed = safeJsonParse(payload);
  assert.equal(parsed.name, 'Alice');
  assert.equal(Object.prototype.isAdmin, undefined);
  assert.equal('__proto__' in parsed, false);
  assert.equal('constructor' in parsed.nested, false);

  const picked = pickAllowedFields(parsed, ['name']);
  assert.equal(picked.name, 'Alice');
  assert.equal('role' in picked, false);

  const deep = '['.repeat(25) + '1' + ']'.repeat(25);
  assert.throws(() => safeJsonParse(deep, { maxDepth: 10 }), { code: 'JSON_MAX_DEPTH' });
});

test('resolveSandboxedPath blocks directory traversal, null bytes, and sibling prefix escapes', () => {
  const base = '/tmp/rankhub-uploads';
  assert.equal(resolveSandboxedPath(base, 'ws-10/photo.png'), '/tmp/rankhub-uploads/ws-10/photo.png');
  assert.throws(() => resolveSandboxedPath(base, '../../etc/passwd'), { code: 'PATH_TRAVERSAL' });
  assert.throws(() => resolveSandboxedPath(base, '../rankhub-uploads-evil/a.png'), { code: 'PATH_TRAVERSAL' });
  assert.throws(() => resolveSandboxedPath(base, 'ok.png\x00.txt'), { code: 'PATH_TRAVERSAL' });
});

test('security-preflight scanner detects inline handlers, unescaped EJS, raw fetch, uncached CSV, and DROP TABLE', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-sec-scan-'));
  fs.mkdirSync(path.join(tmp, 'views'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'src', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'migrations'), { recursive: true });

  fs.writeFileSync(path.join(tmp, 'views', 'bad.ejs'), '<select onchange="go()"><%- pageHeadCode %></select>');
  fs.writeFileSync(path.join(tmp, 'src', 'routes', 'bad-route.js'), "export default () => { fetch('https://x'); reply.type('text/csv'); };");
  fs.writeFileSync(path.join(tmp, 'migrations', '999_bad.sql'), 'DROP TABLE users;');

  const res = scanRepository(tmp);
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map((f) => f.rule));
  assert.ok(rules.has('CSP_INLINE_HANDLER'));
  assert.ok(rules.has('EJS_UNESCAPED_OUTPUT'));
  assert.ok(rules.has('RAW_OUTBOUND_FETCH'));
  assert.ok(rules.has('UNCACHED_CSV_EXPORT'));
  assert.ok(rules.has('MIGRATION_DROP_TABLE'));

  fs.rmSync(tmp, { recursive: true, force: true });
});
