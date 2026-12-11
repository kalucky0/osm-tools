import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const OUT_DIR = resolve(import.meta.dir, '../assets/icons');
const SIZES = [16, 32, 48, 128];

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + data.length + 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput), false);
  return out;
}

function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }

  // Wrap deflate with zlib header + adler32
  const compressed = Bun.deflateSync(raw, { level: 9 });
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < raw.length; i++) {
    s1 = (s1 + raw[i]!) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  const zlibData = new Uint8Array(2 + compressed.length + 4);
  zlibData[0] = 0x78;
  zlibData[1] = 0x9c;
  zlibData.set(compressed, 2);
  new DataView(zlibData.buffer).setUint32(2 + compressed.length, adler, false);

  const chunks = [
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibData),
    pngChunk('IEND', new Uint8Array(0)),
  ];

  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const png = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    png.set(c, offset);
    offset += c.length;
  }
  return png;
}

function pointInPoly(x: number, y: number, poly: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function renderIcon(size: number): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const poly: Array<[number, number]> = [
    [0.24, 0.28],
    [0.72, 0.22],
    [0.78, 0.68],
    [0.42, 0.78],
    [0.22, 0.62],
  ];

  const ss = 4; // 4x4 supersampling for crisp anti-aliasing
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;

      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (px + (sx + 0.5) / ss) / size;
          const v = (py + (sy + 0.5) / ss) / size;

          // Rounded square background
          const rad = 0.22;
          const qx = Math.max(Math.abs(u - 0.5) - (0.5 - rad), 0);
          const qy = Math.max(Math.abs(v - 0.5) - (0.5 - rad), 0);
          if (Math.hypot(qx, qy) > rad) continue;

          // Background gradient (#1f6f3c -> #164e32)
          let r = 24 + (1 - v) * 14;
          let g = 96 + (1 - v) * 32;
          let b = 58 + (1 - v) * 18;
          let a = 255;

          // Enclosed green fill area
          if (pointInPoly(u, v, poly)) {
            r = 74;
            g = 222;
            b = 128;
          }

          // Crisp white polygon boundary edges
          let minEdge = Infinity;
          for (let i = 0; i < poly.length; i++) {
            const p1 = poly[i]!;
            const p2 = poly[(i + 1) % poly.length]!;
            minEdge = Math.min(minEdge, distToSegment(u, v, p1[0], p1[1], p2[0], p2[1]));
          }
          if (minEdge < 0.038) {
            r = 255;
            g = 255;
            b = 255;
          }

          // Vertex nodes
          for (const [vx, vy] of poly) {
            const d = Math.hypot(u - vx, v - vy);
            if (d < 0.068) {
              r = 255;
              g = 255;
              b = 255;
            }
            if (d < 0.036) {
              r = 22;
              g = 101;
              b = 52;
            }
          }

          rSum += r;
          gSum += g;
          bSum += b;
          aSum += a;
        }
      }

      const samples = ss * ss;
      const idx = (py * size + px) * 4;
      if (aSum > 0) {
        rgba[idx] = Math.round(rSum / samples);
        rgba[idx + 1] = Math.round(gSum / samples);
        rgba[idx + 2] = Math.round(bSum / samples);
        rgba[idx + 3] = Math.round(aSum / samples);
      }
    }
  }

  return encodePng(size, size, rgba);
}

await mkdir(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = renderIcon(size);
  await writeFile(join(OUT_DIR, `icon-${size}.png`), png);
}
console.log(`Generated icons (${SIZES.join(', ')}) in assets/icons/`);
