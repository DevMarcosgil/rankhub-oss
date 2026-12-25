// The iPhone snapshot is not executed here. This checks the source contract the device build has to keep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const swift = fs.readFileSync(new URL('../mobile/plugins/roomscan/ios/Sources/RoomScanPlugin/RoomScanPlugin.swift', import.meta.url), 'utf8');

test('the device copy is written before the scan crosses the bridge and leaves furniture out', () => {
  const writeAt = swift.indexOf('RoomScanArchive.write');
  const resolveAt = swift.indexOf('call.resolve(payload)', writeAt);
  assert.ok(writeAt > 0 && resolveAt > writeAt, 'snapshot write precedes the bridge resolve');
  assert.match(swift, /options: \[\.atomic, \.completeFileProtectionUntilFirstUserAuthentication\]/);
  assert.match(swift, /isExcludedFromBackup = true/);
  assert.match(swift, /deleteSnapshot/);
  const archive = swift.slice(swift.indexOf('enum RoomScanArchive'));
  assert.match(archive, /fixtureCategories/);
  assert.match(archive, /objectsAreAllowed/);
  assert.match(archive, /"storage", "toilet", "bathtub", "sink"/);
  assert.doesNotMatch(swift, /case \.chair|case \.sofa|case \.bed|case \.table|case \.television/);
  assert.doesNotMatch(archive, /loopOf|roomFromScan/);
  assert.match(archive, /accountId/);
  assert.match(archive, /workspaceId/);
  assert.match(archive, /estimateId/);
});

test('the next room can be finished and keeps the original tracking session', () => {
  const begin = swift.split('private func beginRoom() {')[1]?.split('\n    }')[0] || '';
  assert.match(begin, /doneButton\.isEnabled = true/);
  assert.match(begin, /captureView\?\.captureSession\.run/);
  const add = swift.split('private func addTapped() {')[1].split('\n    }')[0];
  assert.match(add, /kept\.append\(room\)[\s\S]*beginRoom\(\)/);
  const done = swift.split('private func doneTapped() {')[1].split('\n    }')[0];
  assert.match(done, /#available\(iOS 17\.0, \*\)[\s\S]*stop\(pauseARSession: false\)[\s\S]*else[\s\S]*stop\(\)/);
});

test('processed rooms are archived before Add room is offered', () => {
  const ready = swift.split('func captureView(didPresent')[1].split('private func finish')[0];
  assert.match(ready, /saveProcessedRoom\([\s\S]*addButton\.isHidden/);
  assert.match(swift, /copies\.afterWrites/);
});
