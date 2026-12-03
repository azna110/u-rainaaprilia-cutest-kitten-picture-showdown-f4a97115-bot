// Cutest Kitten Picture Showdown — make.fun entry
//
// A tiny deterministic vector kitten, drawn with code and nothing else.
// main.ts renders one 1024x1024 PNG of a ginger kitten sitting in a
// teacup (yarn ball, butterfly, little steam hearts) and writes it to
// /output/entry.png.
//
// Deterministic by construction: no clock, no randomness, no network,
// no input files. Every run produces the exact same bytes. The picture
// is drawn with a small supersampled rasterizer (2x) and encoded with a
// hand-rolled PNG writer on top of node:zlib. Node 22+ only, no deps.
//
// Run:  node main.ts
// Out:  /output/entry.png  (PNG, 1024x1024, well under the 1 MiB gate)

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

// ------------------------------------------------------------------ PNG --

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// rgb: 3 bytes per pixel, row-major, no filter bytes. Returns a PNG file.
function encodePNG(width: number, height: number, rgb: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type 2 = truecolour RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 3)] = 0; // filter: none
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (1 + width * 3) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// -------------------------------------------------------------- rasterizer --

type RGB = [number, number, number]; // 0..255 each

const SS = 2; // supersample factor (render at 2x, box-downsample)
const W = 1024;
const H = 1024;
const W2 = W * SS;
const H2 = H * SS;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpColor(c1: RGB, c2: RGB, t: number): RGB {
  return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
}

// Rotate point (x, y) around centre (cx, cy) by angle radians.
function rot(x: number, y: number, cx: number, cy: number, a: number): [number, number] {
  const dx = x - cx;
  const dy = y - cy;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [cx + dx * c - dy * s, cy + dx * s + dy * c];
}

class Canvas {
  // RGB buffer at 2x resolution.
  buf = new Uint8ClampedArray(W2 * H2 * 3);

  // Blend one 2x pixel.
  private px(x: number, y: number, r: number, g: number, b: number, a: number): void {
    if (x < 0 || y < 0 || x >= W2 || y >= H2) return;
    const i = (y * W2 + x) * 3;
    if (a >= 1) {
      this.buf[i] = r;
      this.buf[i + 1] = g;
      this.buf[i + 2] = b;
      return;
    }
    const ia = 1 - a;
    this.buf[i] = r * a + this.buf[i] * ia;
    this.buf[i + 1] = g * a + this.buf[i + 1] * ia;
    this.buf[i + 2] = b * a + this.buf[i + 2] * ia;
  }

  // Fill a polygon (points in 1024-space) with even-odd scanline fill.
  fillPoly(pts: Array<[number, number]>, color: RGB, alpha = 1): void {
    if (pts.length < 3 || alpha <= 0) return;
    let minY = Infinity;
    let maxY = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const [x, y] of pts) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
    const y0 = Math.max(0, Math.floor(minY * SS));
    const y1 = Math.min(H2 - 1, Math.ceil(maxY * SS));
    const x0 = Math.max(0, Math.floor(minX * SS));
    const x1 = Math.min(W2 - 1, Math.ceil(maxX * SS));
    const [r, g, b] = color;
    const n = pts.length;
    for (let y = y0; y <= y1; y++) {
      const sy = (y + 0.5) / SS; // scanline centre in 1024-space
      const xs: number[] = [];
      for (let i = 0; i < n; i++) {
        const [x1p, y1p] = pts[i];
        const [x2p, y2p] = pts[(i + 1) % n];
        if ((y1p <= sy && y2p > sy) || (y2p <= sy && y1p > sy)) {
          xs.push(x1p + ((sy - y1p) * (x2p - x1p)) / (y2p - y1p));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b2) => a - b2);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(x0, Math.ceil(xs[k] * SS - 0.5));
        const xb = Math.min(x1, Math.floor(xs[k + 1] * SS - 0.5));
        for (let x = xa; x <= xb; x++) this.px(x, y, r, g, b, alpha);
      }
    }
  }

  circle(cx: number, cy: number, rad: number, color: RGB, alpha = 1): void {
    this.ellipse(cx, cy, rad, rad, color, alpha);
  }

  ellipse(cx: number, cy: number, rx: number, ry: number, color: RGB, alpha = 1): void {
    const pts: Array<[number, number]> = [];
    const steps = 56;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      pts.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
    }
    this.fillPoly(pts, color, alpha);
  }

  // Ring sector: annulus between radii rOut/rIn, angles a0..a1 (radians).
  ringArc(
    cx: number,
    cy: number,
    rOut: number,
    rIn: number,
    a0: number,
    a1: number,
    color: RGB,
    alpha = 1,
  ): void {
    const pts: Array<[number, number]> = [];
    const steps = 40;
    for (let i = 0; i <= steps; i++) {
      const a = a0 + ((a1 - a0) * i) / steps;
      pts.push([cx + Math.cos(a) * rOut, cy + Math.sin(a) * rOut]);
    }
    for (let i = steps; i >= 0; i--) {
      const a = a0 + ((a1 - a0) * i) / steps;
      pts.push([cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn]);
    }
    this.fillPoly(pts, color, alpha);
  }

  roundedRect(x: number, y: number, w: number, h: number, r: number, color: RGB, alpha = 1): void {
    const pts: Array<[number, number]> = [];
    const corners: Array<[number, number, number]> = [
      [x + w - r, y + r, -Math.PI / 2],
      [x + w - r, y + h - r, 0],
      [x + r, y + h - r, Math.PI / 2],
      [x + r, y + r, Math.PI],
    ];
    for (const [cx, cy, a0] of corners) {
      for (let i = 0; i <= 8; i++) {
        const a = a0 + (i / 8) * (Math.PI / 2);
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
      }
    }
    this.fillPoly(pts, color, alpha);
  }

  // Thick line drawn as a chain of stamped discs (round caps + joins).
  strokeLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    width: number,
    color: RGB,
    alpha = 1,
  ): void {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(1, Math.ceil(len / 0.75));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      this.circle(lerp(x1, x2, t), lerp(y1, y2, t), width / 2, color, alpha);
    }
  }

  // Quadratic bezier stroked the same way.
  strokeQuad(
    x1: number,
    y1: number,
    cx: number,
    cy: number,
    x2: number,
    y2: number,
    width: number,
    color: RGB,
    alpha = 1,
  ): void {
    let px = x1;
    let py = y1;
    const steps = 48;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      const x = mt * mt * x1 + 2 * mt * t * cx + t * t * x2;
      const y = mt * mt * y1 + 2 * mt * t * cy + t * t * y2;
      this.strokeLine(px, py, x, y, width, color, alpha);
      px = x;
      py = y;
    }
  }

  // Classic parametric heart, centred at (cx, cy), size = half-width.
  heart(cx: number, cy: number, size: number, rotA: number, color: RGB, alpha = 1): void {
    const pts: Array<[number, number]> = [];
    const steps = 48;
    for (let i = 0; i < steps; i++) {
      const t = (i / steps) * Math.PI * 2;
      const hx = 16 * Math.pow(Math.sin(t), 3);
      const hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      const [rx, ry] = rot(cx + (hx / 16) * size, cy - (hy / 16) * size, cx, cy, rotA);
      pts.push([rx, ry]);
    }
    this.fillPoly(pts, color, alpha);
  }

  // Four-point sparkle star.
  star(cx: number, cy: number, size: number, color: RGB, alpha = 1): void {
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
      const r = i % 2 === 0 ? size : size * 0.28;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    this.fillPoly(pts, color, alpha);
  }

  // Vertical gradient background, drawn as thin horizontal bands.
  vgrad(top: RGB, bottom: RGB): void {
    const bands = 128;
    for (let i = 0; i < bands; i++) {
      const t0 = i / bands;
      const t1 = (i + 1) / bands;
      const c = lerpColor(top, bottom, (t0 + t1) / 2);
      this.fillPoly(
        [
          [0, t0 * H],
          [W, t0 * H],
          [W, t1 * H],
          [0, t1 * H],
        ],
        c,
        1,
      );
    }
  }

  // Soft radial glow: concentric discs fading out.
  glow(cx: number, cy: number, radius: number, color: RGB, peakAlpha: number): void {
    const steps = 24;
    for (let i = steps; i >= 1; i--) {
      const t = i / steps;
      this.circle(cx, cy, radius * t, color, peakAlpha * (1 - t) * 0.35);
    }
  }

  // Box-downsample the 2x buffer to 1024x1024 RGB.
  downsample(): Uint8Array {
    const out = new Uint8Array(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 3;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = 0; dy < SS; dy++) {
          for (let dx = 0; dx < SS; dx++) {
            const i = ((y * SS + dy) * W2 + (x * SS + dx)) * 3;
            r += this.buf[i];
            g += this.buf[i + 1];
            b += this.buf[i + 2];
          }
        }
        const n = SS * SS;
        out[o] = Math.round(r / n);
        out[o + 1] = Math.round(g / n);
        out[o + 2] = Math.round(b / n);
      }
    }
    return out;
  }
}

// ----------------------------------------------------------------- palette --

const CREAM_TOP: RGB = [255, 239, 217];
const CREAM_BOTTOM: RGB = [255, 221, 190];
const SUN: RGB = [255, 246, 201];
const WHITE: RGB = [255, 255, 255];
const RUG: RGB = [243, 198, 189];
const SHADOW: RGB = [232, 168, 143];
const SAUCER_RIM: RGB = [242, 184, 160];
const SAUCER: RGB = [255, 247, 236];
const CUP: RGB = [246, 169, 124];
const CUP_BAND: RGB = [255, 241, 224];
const TEA: RGB = [251, 224, 190];
const FUR: RGB = [242, 166, 90];
const FUR_DARK: RGB = [222, 138, 61];
const FUR_LIGHT: RGB = [255, 227, 194];
const INNER_EAR: RGB = [247, 168, 160];
const NOSE: RGB = [232, 122, 138];
const IRIS: RGB = [217, 154, 43];
const PUPIL: RGB = [46, 33, 24];
const MOUTH: RGB = [138, 90, 59];
const WHISKER: RGB = [138, 106, 82];
const BLUSH: RGB = [244, 155, 144];
const YARN: RGB = [232, 93, 93];
const YARN_DARK: RGB = [201, 74, 74];
const HEART: RGB = [242, 139, 155];
const WING_A: RGB = [183, 166, 232];
const WING_B: RGB = [143, 184, 232];
const SPARKLE: RGB = [255, 243, 176];

// ------------------------------------------------------------- the picture --

function drawBackground(cv: Canvas): void {
  cv.vgrad(CREAM_TOP, CREAM_BOTTOM);
  cv.glow(770, 210, 380, SUN, 0.9);
  cv.glow(512, 512, 520, WHITE, 0.25);
  // soft bokeh dots
  cv.circle(180, 200, 26, WHITE, 0.16);
  cv.circle(880, 520, 18, WHITE, 0.16);
  cv.circle(120, 560, 14, WHITE, 0.14);
  cv.circle(830, 150, 22, WHITE, 0.14);
  cv.circle(250, 860, 16, WHITE, 0.12);
  cv.circle(920, 760, 20, WHITE, 0.12);
  // rug the cup sits on
  cv.ellipse(512, 908, 400, 76, RUG, 1);
  cv.ellipse(512, 880, 282, 30, SHADOW, 0.35);
}

function drawSaucerAndCup(cv: Canvas): void {
  // saucer
  cv.ellipse(512, 848, 265, 44, SAUCER_RIM, 1);
  cv.ellipse(512, 842, 245, 38, SAUCER, 1);
  cv.ellipse(512, 838, 200, 28, [255, 252, 246], 1);
  // handle, drawn behind the cup body
  cv.ringArc(668, 715, 82, 50, -1.35, 1.35, CUP, 1);
  // cup body
  cv.roundedRect(372, 612, 280, 226, 46, CUP, 1);
  // rim: cream lip, then the tea surface inside
  cv.ellipse(512, 612, 140, 24, CUP_BAND, 1);
  cv.ellipse(512, 612, 112, 18, TEA, 1);
  // cream band around the cup with a little heart
  cv.roundedRect(392, 706, 240, 38, 18, CUP_BAND, 1);
  cv.heart(512, 725, 13, 0, HEART, 1);
}

function drawYarn(cv: Canvas): void {
  // loose thread curving from the ball toward the cup
  cv.strokeQuad(344, 884, 420, 922, 472, 876, 5, YARN_DARK, 1);
  // the ball
  cv.circle(298, 852, 56, YARN, 1);
  // wrapped-thread arcs on the ball
  cv.ringArc(298, 852, 52, 44, 0.4, 2.2, YARN_DARK, 0.85);
  cv.ringArc(298, 852, 38, 30, 2.6, 4.4, YARN_DARK, 0.85);
  cv.ringArc(298, 852, 24, 17, 4.9, 6.1, YARN_DARK, 0.85);
  cv.circle(298, 852, 8, YARN_DARK, 0.6);
}

function drawKitten(cv: Canvas): void {
  // tail draped over the left rim, curling down the cup, cream tip
  cv.strokeQuad(455, 622, 400, 592, 362, 612, 30, FUR, 1);
  cv.strokeQuad(362, 612, 332, 640, 332, 690, 30, FUR, 1);
  cv.strokeQuad(332, 690, 334, 740, 362, 768, 30, FUR, 1);
  cv.strokeQuad(362, 768, 385, 782, 408, 772, 30, FUR, 1);
  cv.circle(408, 772, 13, FUR_LIGHT, 1);

  // ears (outer fur, then pink inner ear)
  cv.fillPoly(
    [
      [398, 384],
      [436, 296],
      [492, 388],
    ],
    FUR,
    1,
  );
  cv.fillPoly(
    [
      [424, 366],
      [444, 318],
      [472, 368],
    ],
    INNER_EAR,
    1,
  );
  cv.fillPoly(
    [
      [626, 384],
      [588, 296],
      [532, 388],
    ],
    FUR,
    1,
  );
  cv.fillPoly(
    [
      [600, 366],
      [580, 318],
      [552, 368],
    ],
    INNER_EAR,
    1,
  );

  // head
  cv.ellipse(512, 472, 152, 138, FUR, 1);
  // forehead stripes
  cv.roundedRect(478, 332, 14, 40, 7, FUR_DARK, 1);
  cv.roundedRect(505, 326, 14, 46, 7, FUR_DARK, 1);
  cv.roundedRect(532, 332, 14, 40, 7, FUR_DARK, 1);
  // cheek stripes
  cv.fillPoly(
    [
      [372, 470],
      [396, 462],
      [400, 474],
      [376, 482],
    ],
    FUR_DARK,
    1,
  );
  cv.fillPoly(
    [
      [368, 500],
      [392, 494],
      [394, 506],
      [370, 512],
    ],
    FUR_DARK,
    1,
  );
  cv.fillPoly(
    [
      [652, 470],
      [628, 462],
      [624, 474],
      [648, 482],
    ],
    FUR_DARK,
    1,
  );
  cv.fillPoly(
    [
      [656, 500],
      [632, 494],
      [630, 506],
      [654, 512],
    ],
    FUR_DARK,
    1,
  );

  // big amber eyes, looking up toward the butterfly
  for (const ex of [452, 572]) {
    cv.circle(ex, 468, 37, [160, 110, 50], 1);
    cv.circle(ex, 468, 31, IRIS, 1);
    cv.circle(ex + 4, 464, 15, PUPIL, 1);
    cv.circle(ex - 10, 456, 9, WHITE, 1);
    cv.circle(ex + 12, 478, 4, WHITE, 0.9);
  }
  // sleepy-happy upper lids: a soft fur arc over each eye
  cv.strokeQuad(420, 452, 452, 428, 484, 452, 7, FUR, 1);
  cv.strokeQuad(540, 452, 572, 428, 604, 452, 7, FUR, 1);

  // muzzle, nose, mouth
  cv.ellipse(512, 545, 72, 46, FUR_LIGHT, 1);
  cv.fillPoly(
    [
      [496, 516],
      [528, 516],
      [512, 538],
    ],
    NOSE,
    1,
  );
  cv.circle(512, 532, 8, NOSE, 1);
  cv.strokeQuad(512, 540, 500, 552, 490, 556, 4, MOUTH, 1);
  cv.strokeQuad(512, 540, 524, 552, 534, 556, 4, MOUTH, 1);

  // blush
  cv.ellipse(414, 542, 26, 15, BLUSH, 0.5);
  cv.ellipse(610, 542, 26, 15, BLUSH, 0.5);

  // whiskers
  cv.strokeLine(452, 530, 374, 516, 3, WHISKER, 0.75);
  cv.strokeLine(450, 544, 372, 546, 3, WHISKER, 0.75);
  cv.strokeLine(452, 558, 376, 574, 3, WHISKER, 0.75);
  cv.strokeLine(572, 530, 650, 516, 3, WHISKER, 0.75);
  cv.strokeLine(574, 544, 652, 546, 3, WHISKER, 0.75);
  cv.strokeLine(572, 558, 648, 574, 3, WHISKER, 0.75);

  // chest fluff peeking over the rim, paws draped on the rim
  cv.ellipse(512, 634, 82, 40, FUR_LIGHT, 1);
  cv.ellipse(446, 620, 36, 22, FUR, 1);
  cv.ellipse(578, 620, 36, 22, FUR, 1);
  cv.strokeLine(436, 610, 436, 626, 3, FUR_DARK, 1);
  cv.strokeLine(456, 610, 456, 626, 3, FUR_DARK, 1);
  cv.strokeLine(568, 610, 568, 626, 3, FUR_DARK, 1);
  cv.strokeLine(588, 610, 588, 626, 3, FUR_DARK, 1);
}

function drawExtras(cv: Canvas): void {
  // butterfly the kitten is watching
  cv.ellipse(742, 344, 26, 36, WING_A, 1);
  cv.ellipse(798, 344, 26, 36, WING_B, 1);
  cv.ellipse(750, 384, 16, 22, WING_B, 1);
  cv.ellipse(790, 384, 16, 22, WING_A, 1);
  cv.circle(738, 338, 7, WHITE, 0.8);
  cv.circle(802, 338, 7, WHITE, 0.8);
  cv.ellipse(770, 362, 6, 20, [70, 60, 80], 1);
  cv.strokeLine(766, 344, 754, 322, 3, [70, 60, 80], 1);
  cv.strokeLine(774, 344, 786, 322, 3, [70, 60, 80], 1);
  cv.circle(754, 322, 4, [70, 60, 80], 1);
  cv.circle(786, 322, 4, [70, 60, 80], 1);

  // steam hearts rising from the cup
  cv.heart(440, 262, 24, -0.2, HEART, 0.9);
  cv.heart(560, 228, 32, 0.15, HEART, 0.9);
  cv.heart(640, 300, 18, 0.3, HEART, 0.8);

  // sparkles
  cv.star(250, 300, 16, SPARKLE, 0.9);
  cv.star(800, 620, 12, SPARKLE, 0.9);
  cv.star(180, 700, 10, SPARKLE, 0.9);
  cv.star(860, 300, 14, SPARKLE, 0.9);
}

// --------------------------------------------------------------------- main --

function render(): Buffer {
  const cv = new Canvas();
  drawBackground(cv);
  drawSaucerAndCup(cv);
  drawYarn(cv);
  drawKitten(cv);
  drawExtras(cv);
  return encodePNG(W, H, cv.downsample());
}

function main(): void {
  const outDir = "/output";
  fs.mkdirSync(outDir, { recursive: true });
  const png = render();
  const outPath = path.join(outDir, "entry.png");
  fs.writeFileSync(outPath, png);
  console.log(`wrote ${outPath} (${png.length} bytes, ${W}x${H})`);
}

main();
