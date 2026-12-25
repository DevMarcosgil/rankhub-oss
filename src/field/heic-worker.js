import decode from 'heic-decode';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { stripJpeg } from './exif-strip.js';

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const frames = await decode.all({ buffer: Buffer.concat(chunks) });
  try {
    const frame = frames[0];
    if (!frame || frame.width < 1 || frame.height < 1 || frame.width * frame.height > 50000000) throw new Error('Image dimensions exceed limit');
    const { width, height, data } = await frame.decode();
    const scale = Math.min(1, Number(process.argv[2]) / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const canvas = createCanvas(w, h);
    const rgba = new Uint8ClampedArray(w * h * 4);
    // Sample directly from the decoded frame; the only additional bitmap is the smaller output.
    for (let y = 0; y < h; y++) {
      const row = Math.min(height - 1, Math.floor((y + 0.5) * height / h)) * width;
      for (let x = 0; x < w; x++) {
        const src = (row + Math.min(width - 1, Math.floor((x + 0.5) * width / w))) * 4;
        const dest = (y * w + x) * 4;
        const alpha = data[src + 3] / 255;
        for (let c = 0; c < 3; c++) rgba[dest + c] = Math.round(data[src + c] * alpha + 255 * (1 - alpha));
        rgba[dest + 3] = 255;
      }
    }
    canvas.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
    process.stdout.write(stripJpeg(canvas.toBuffer('image/jpeg', 84)));
  } finally { frames.dispose(); }
}
main().catch(() => { process.exitCode = 1; });
