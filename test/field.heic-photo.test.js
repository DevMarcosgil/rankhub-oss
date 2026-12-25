import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadImage } from '@napi-rs/canvas';
import { heicJpeg } from '../src/field/heic-photo.js';
import { serverThumb, setThumbTools } from '../src/field/photo-ingest.js';

const fixture = fileURLToPath(new URL('./fixtures/roofr/gradient.heic', import.meta.url));
test('a HEIC original becomes a correctly scaled JPEG on a host without ffmpeg', async () => {
  setThumbTools({ ffmpeg: false });
  try {
    const original = await readFile(fixture);
    for (const [bytes, width, height] of [
      [await heicJpeg(original, 32), 32, 16], [await serverThumb(fixture, 'image/heic'), 64, 32],
    ]) {
      assert.ok(bytes);
      assert.deepEqual([...bytes.subarray(0, 3)], [255, 216, 255]);
      const image = await loadImage(bytes);
      assert.deepEqual([image.width, image.height], [width, height]);
      assert.equal(bytes.includes(Buffer.from('Exif\0\0')), false);
    }
    assert.equal(await heicJpeg(Buffer.from('not an image'), 32), null);
  } finally { setThumbTools(); }
});
