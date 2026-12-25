// Sheet and roll counts, pure. Hand arithmetic, no prices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sheetFromArea, rollFromArea, wallRollout, parseWalls } from '../src/field/sheet-rollout.js';

test('sheets from an area: next whole sheet after waste', () => {
  const exact = sheetFromArea({ areaSf: 320, widthFt: 4, lengthFt: 8, wastePercent: 0 });
  assert.equal(exact.sheetSf, 32);
  assert.equal(exact.sheets, 10);
  assert.equal(exact.orderSf, 320);
  const over = sheetFromArea({ areaSf: 100, widthFt: 4, lengthFt: 8, wastePercent: 0 });
  assert.equal(over.sheets, 4, '100 / 32 rounds up to 4');
  assert.equal(over.orderSf, 128);
  const waste = sheetFromArea({ areaSf: 320, widthFt: 4, lengthFt: 8, wastePercent: 10 });
  assert.equal(waste.needSf, 352);
  assert.equal(waste.sheets, 11);
  assert.equal(sheetFromArea({ areaSf: 100, widthFt: 0, lengthFt: 8 }).sheets, 0);
  assert.equal(sheetFromArea({ areaSf: -5, widthFt: 4, lengthFt: 8 }).sheets, 0);
});

test('rolls: lap comes off the width before the roll is counted', () => {
  // 36 in roll, 2 in lap, 100 ft: cover (34/12)*100 = 283.1/3 sq ft. 500 sq ft takes 2 rolls.
  const felt = rollFromArea({ areaSf: 500, widthIn: 36, lengthFt: 100, lapIn: 2, wastePercent: 0 });
  assert.ok(Math.abs(felt.coverWidthFt - 34 / 12) < 0.01);
  assert.ok(Math.abs(felt.coverSf - (34 / 12) * 100) < 0.02);
  assert.equal(felt.rolls, 2);
  const tight = rollFromArea({ areaSf: (34 / 12) * 100, widthIn: 36, lengthFt: 100, lapIn: 2 });
  assert.equal(tight.rolls, 1, 'an exact cover is one roll');
  assert.equal(rollFromArea({ areaSf: 10, widthIn: 36, lengthFt: 100, lapIn: 36 }).rolls, 0, 'a lap that eats the whole width covers nothing');
});

test('walls: vertical 4x8 on a 12 x 8 and a 10 x 8, then 10 percent waste', () => {
  const laid = wallRollout({ walls: [{ lengthFt: 12, heightFt: 8 }, { lengthFt: 10, heightFt: 8 }], widthFt: 4, lengthFt: 8, orientation: 'vertical', wastePercent: 10 });
  assert.equal(laid.sheets, 3 + 3, '12/4 and ceil(10/4), one course high');
  assert.equal(laid.sheetsWithWaste, 7, 'ceil(6 * 1.10)');
  const flat = wallRollout({ walls: [{ lengthFt: 12, heightFt: 8 }], widthFt: 4, lengthFt: 8, orientation: 'horizontal' });
  assert.equal(flat.sheets, 4, 'ceil(12/8) along x ceil(8/4) high');
  assert.deepEqual(parseWalls('living 12x8, garage 10 × 9'), [{ lengthFt: 12, heightFt: 8 }, { lengthFt: 10, heightFt: 9 }]);
  assert.equal(wallRollout({ walls: [] }).sheetsWithWaste, 0);
});
