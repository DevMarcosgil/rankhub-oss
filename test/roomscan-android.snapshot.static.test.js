// The Android scan is not executed here. This checks the source contract the
// device build has to keep — the sibling of roomscan.snapshot.static.test.js
// for the iPhone plugin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const base = new URL('../mobile/plugins/roomscan/android/src/main/java/pro/centraltree/rankhub/roomscan/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, base), 'utf8');
const plugin = read('RoomScanPlugin.kt');
const activity = read('RoomScanActivity.kt');
const archive = read('archive/RoomScanArchive.kt');
const geometry = read('geometry/RoomGeometry.kt');

test('the Android bridge exposes the same RoomScan methods and result keys as iOS', () => {
  assert.match(plugin, /@CapacitorPlugin\(name = "RoomScan"\)/);
  for (const method of ['isSupported', 'scan', 'listSnapshots', 'readSnapshot', 'deleteSnapshot']) {
    assert.match(plugin, new RegExp(`fun ${method}\\(call: PluginCall\\)`));
  }
  for (const key of ['"supported"', '"room"', '"snapshotId"', '"snapshotError"', '"cancelled"', '"savedRooms"', '"snapshots"', '"scan"', '"deleted"']) {
    assert.ok(plugin.includes(key), `plugin result key ${key}`);
  }
  assert.match(plugin, /Scan recovery needs this account, workspace and estimate\./);
});

test('completed rooms are archived before the scan result is built, and furniture is left out', () => {
  const completeAt = activity.indexOf('private fun completeRoom()');
  const writeAt = activity.indexOf('archive.write(', completeAt);
  const finishAt = activity.indexOf('private fun finishOk()');
  assert.ok(completeAt > 0 && writeAt > completeAt && finishAt > writeAt, 'room archive write precedes finish');
  assert.match(archive, /FIXTURE_CATEGORIES/);
  assert.match(archive, /"storage", "toilet", "bathtub", "sink"/);
  assert.match(archive, /objectsAreAllowed/);
  assert.doesNotMatch(archive, /"bed"|"sofa"|"chair"|"television"/);
  assert.match(archive, /Regex\("\^\[1-9\]\[0-9\]\{0,17\}\$"\)/);
});

test('the geometry core emits the shared record and never closes walls itself', () => {
  assert.match(geometry, /"units" to "meters"/);
  assert.match(geometry, /"walls" to walls\.map/);
  assert.doesNotMatch(geometry, /import android|com\.google\.ar/);
});
