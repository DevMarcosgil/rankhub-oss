import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { getTool } from '../src/tools/registry.js';
import '../src/tools/seo-optimizer.js';

test('the registered SEO Optimizer handler selects the shipped custom template', () => {
  // The view registry sweep skips handlers that omit view entirely. The render tests pass
  // a template directly. Neither catches the optimizer accidentally falling back to tool.ejs.
  const { handler } = getTool('seo/optimizer');
  const selected = /\bview\s*:\s*(['"])([^'"]+)\1/.exec(handler.toString())?.[2];
  assert.equal(selected, 'optimizer');
  const template = new URL('../views/tools/' + selected + '.ejs', import.meta.url);
  assert.ok(statSync(template).isFile());
});
