// Lane 3 (GHL parity): the pure rules behind color-coded tags (GHL-112) and conditional custom fields (GHL-108).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TAG_COLORS, colorKey, isVisible, visibleKeys } from '../src/crm/field-rules.js';

const F = (field_key, field_type = 'text', rule = null) => ({ field_key, field_type, show_if_field: rule?.[0] ?? null, show_if_value: rule?.[1] ?? null });

test('tag colors: only palette keys are accepted, never raw CSS', () => {
  assert.equal(TAG_COLORS.length, 10);
  assert.equal(colorKey('Red'), 'red');
  assert.equal(colorKey(' teal '), 'teal');
  assert.equal(colorKey('#ff0000'), null);
  assert.equal(colorKey('red; background:url(x)'), null);
  assert.equal(colorKey('nope', 'gray'), 'gray');
  assert.equal(colorKey(undefined), null);
});

test('conditional fields: shown only when the controller holds the wanted value', () => {
  const fields = [F('service', 'select'), F('roof_type', 'text', ['service', 'Roofing'])];
  assert.equal(isVisible(fields[0], {}, fields), true, 'a field with no rule is always shown');
  assert.equal(isVisible(fields[1], { service: 'Roofing' }, fields), true);
  assert.equal(isVisible(fields[1], { service: 'Gutters' }, fields), false);
  assert.equal(isVisible(fields[1], {}, fields), false, 'an empty controller does not match');
  assert.deepEqual([...visibleKeys(fields, { service: 'Gutters' })], ['service']);
  assert.deepEqual([...visibleKeys(fields, { service: 'Roofing' })].sort(), ['roof_type', 'service']);
});

test('conditional fields: checkbox controllers treat missing as 0; chains need every link shown; loops hide both', () => {
  const fields = [F('has_leak', 'checkbox'), F('leak_where', 'text', ['has_leak', '1']), F('leak_detail', 'text', ['leak_where', 'Roof'])];
  assert.equal(isVisible(fields[1], {}, fields), false);
  assert.equal(isVisible(fields[1], { has_leak: '1' }, fields), true);
  assert.equal(isVisible(fields[2], { has_leak: '0', leak_where: 'Roof' }, fields), false, 'grandchild stays hidden while its parent is hidden');
  assert.equal(isVisible(fields[2], { has_leak: '1', leak_where: 'Roof' }, fields), true);
  const zero = [F('a', 'checkbox'), F('b', 'text', ['a', '0'])];
  assert.equal(isVisible(zero[1], {}, zero), true, 'an unticked checkbox equals 0');
  const loop = [F('x', 'text', ['y', '1']), F('y', 'text', ['x', '1'])];
  assert.equal(isVisible(loop[0], { x: '1', y: '1' }, loop), false);
  assert.equal(isVisible(loop[1], { x: '1', y: '1' }, loop), false);
  const orphan = [F('z', 'text', ['gone', '1'])];
  assert.equal(isVisible(orphan[0], {}, orphan), true, 'a rule pointing at a removed field does not hide the field');
});
