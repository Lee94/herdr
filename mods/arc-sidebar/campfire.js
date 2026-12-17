// A campfire in dots, for the sidebar: a ring of stones, crossed logs, three
// tongues of flame and rising sparks, in square dots on an even grid like a
// halftone print. Each dot is one character, "▪" or a space, in JetBrains
// Mono (it ships with Herdr) at 3.333 px with line height 0.6, which puts the
// dots 2 px apart both ways. (A font of our own with 2 x 4 dots per Braille
// character crashed Herdr when it loaded, 2026-12-06: don't bring one back.)
// Nothing here imports herdr, so node can run it (test/campfire.mjs).
//
// campfireFrames({ w, h, count }) returns { dark, mid, faint }: for each ink,
// one entry per text row, { lead, lines }, `lead` dots of space before it and
// `lines` either a list of `count` strings (one per frame, for
// `.frames(list, ms)`) or a single string when the row never changes.
// The three inks never share a dot, so their layers can be drawn on top of
// each other in three colours. Frames loop without a seam.

const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
].map((row) => row.map((v) => (v + 0.5) / 16));

const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (t) => t * t * (3 - 2 * t);

function hash(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Value noise that repeats every `period` lattice cells down y, so flames that
// scroll up by whole periods come back to where they started.
function noise(x, y, period, seed) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = smooth(x - x0), fy = smooth(y - y0);
  const wrap = (v) => ((v % period) + period) % period;
  const ya = wrap(y0), yb = wrap(y0 + 1);
  const a = hash(x0, ya, seed), b = hash(x0 + 1, ya, seed);
  const c = hash(x0, yb, seed), d = hash(x0 + 1, yb, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

// Two octaves, each scrolled up by whole periods over one loop (`phase` 0..1).
function flameNoise(x, y, phase) {
  const p1 = 5, p2 = 10;
  return 0.65 * noise(x * 0.2, y * 0.16 + phase * p1, p1, 1)
    + 0.35 * noise(x * 0.4, y * 0.32 + phase * p2, p2, 2);
}

// Distance from (px, py) to the segment a-b, and where along it (0..1).
function segment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy));
  return { d: Math.hypot(px - ax - t * dx, py - ay - t * dy), t };
}

// One frame, painted back to front: the ground and its glow, the stones
// behind, the embers, the logs, the flames, the stones in front, then the
// sparks. Every dot gets a density (0..1, how likely the dither turns it on)
// and an ink (0 dark, 1 mid, 2 faint), so shapes stay solid and only the
// glow and the edges of the flames are dithered. `phase` runs 0..1.
function scene(w, h, phase) {
  const density = new Float32Array(w * h);
  const ink = new Uint8Array(w * h);
  const tau = Math.PI * 2;
  const cx = w / 2;
  const gy = h - 10; // centre of the ring of stones
  const rx = w * 0.22, ry = h * 0.09;
  const flicker = 0.5 + 0.3 * Math.sin(tau * phase * 3) + 0.2 * Math.sin(tau * phase * 5 + 1.3);
  const paint = (x, y, d, tone) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    density[y * w + x] = d;
    ink[y * w + x] = tone;
  };
  const each = (x0, y0, x1, y1, fn) => {
    for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(h - 1, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(w - 1, Math.ceil(x1)); x++) fn(x, y);
    }
  };

  // The ground: a soft pool of light round the fire. It holds still, so its
  // rows need no frames of their own.
  each(0, gy - ry * 2, w - 1, h - 1, (x, y) => {
    const d = Math.hypot((x - cx) / (w * 0.41), (y - gy - 1.5) / (h * 0.13));
    if (d < 1) paint(x, y, 0.5 * (1 - d), 2);
  });

  // A stone: a rounded lump, dotted lightly on top, shadowed underneath.
  const stone = (sx, sy, a, b) => each(sx - a, sy - b, sx + a, sy + b, (x, y) => {
    const u = (x + 0.5 - sx) / a, v = (y + 0.5 - sy) / b;
    if (u * u + v * v > 1) return;
    if (v > 0.45) paint(x, y, 1, 0);
    else if (v < -0.35) paint(x, y, 0.6, 1);
    else paint(x, y, 1, 1);
  });
  const stones = [];
  const n = 12;
  for (let k = 0; k < n; k++) {
    const angle = (k + 0.5) / n * tau;
    const near = 0.5 + 0.5 * Math.sin(angle); // 1 at the front
    stones.push({ x: cx + Math.cos(angle) * rx, y: gy + Math.sin(angle) * ry, a: 3.4 + 1.6 * near, b: 2.2 + 1.3 * near, near });
  }
  for (const s of stones) if (s.near < 0.5) stone(s.x, s.y, s.a, s.b);

  // Embers on the floor of the ring, glowing unevenly.
  each(cx - rx, gy - ry, cx + rx, gy + ry, (x, y) => {
    const d = Math.hypot((x + 0.5 - cx) / (rx * 0.85), (y + 0.5 - gy) / (ry * 0.8));
    if (d > 1) return;
    paint(x, y, 0.3 + 0.6 * noise(x * 0.45, y * 0.6 + phase * 4, 4, 5), 0);
  });

  // Flames: three teardrop tongues, the middle one tallest, each swaying to
  // its own beat, their edges eaten by noise that scrolls upward. Solid and
  // dark in the heart, then mid, then a faint fringe broken into dots.
  const base = gy - 1;
  const tongues = [
    { x: cx, tall: h * 0.74 * (0.9 + 0.1 * flicker), half: rx * 0.4, beat: 2, at: 0 },
    { x: cx - rx * 0.34, tall: h * 0.42 * (0.8 + 0.2 * Math.sin(tau * (phase * 3 + 0.3))), half: rx * 0.24, beat: 3, at: 0.4 },
    { x: cx + rx * 0.36, tall: h * 0.5 * (0.8 + 0.2 * Math.sin(tau * (phase * 2 + 0.7))), half: rx * 0.22, beat: 1, at: 0.75 },
  ];
  const widest = 0.22; // a teardrop: round below, pointed at the top
  const shape = (up) => (up < widest ? 0.7 + 0.3 * up / widest : Math.pow((1 - up) / (1 - widest), 0.85));
  each(cx - rx, 0, cx + rx, base, (x, y) => {
    let heat = 0;
    for (const f of tongues) {
      const up = (base - y) / f.tall;
      if (up < 0 || up >= 1) continue;
      const sway = Math.sin(tau * (phase * f.beat + f.at) + up * 2.4) * Math.pow(up, 1.5) * w * 0.045;
      const across = Math.abs(x + 0.5 - f.x - sway) / (f.half * shape(up));
      heat = Math.max(heat, (1 - across) * (1.1 - 0.5 * up));
    }
    if (heat <= 0) return;
    const up = (base - y) / tongues[0].tall;
    heat += (flameNoise(x, y, phase) - 0.5) * (0.45 + 0.6 * up);
    if (heat > 0.55) paint(x, y, 1, 0);
    else if (heat > 0.22) paint(x, y, 1, 1);
    else if (heat > 0.04) paint(x, y, 0.3 + heat * 2.5, 2);
  });
  const tall = tongues[0].tall;

  // Logs crossed in front of the flames' base: mid ink against their dark
  // heart, the cut ends faint.
  const logs = [
    [cx - rx * 1.05, gy - 1, cx + rx * 0.3, gy - h * 0.26],
    [cx + rx * 1.05, gy - 1, cx - rx * 0.3, gy - h * 0.26],
  ];
  for (const [ax, ay, bx, by] of logs) {
    each(Math.min(ax, bx) - 2, Math.min(ay, by) - 2, Math.max(ax, bx) + 2, Math.max(ay, by) + 2, (x, y) => {
      const { d, t } = segment(x + 0.5, y + 0.5, ax, ay, bx, by);
      if (d > 1.9) return;
      paint(x, y, 1, t < 0.06 ? 2 : 1);
    });
  }

  for (const s of stones) if (s.near >= 0.5) stone(s.x, s.y, s.a, s.b);

  // Sparks: each rises from the fire on its own path, a whole number of
  // times per loop, swinging a little, and goes out near the top.
  const sparks = 9;
  for (let s = 0; s < sparks; s++) {
    const times = s % 3 === 0 ? 2 : 1;
    const life = (phase * times + hash(s, 0, 11)) % 1;
    if (life > 0.88) continue;
    const startX = cx + (hash(s, 1, 11) - 0.5) * w * 0.14;
    const height = h * (0.4 + 0.45 * hash(s, 2, 11));
    const y = Math.round(base - tall * 0.5 - life * height);
    const x = Math.round(startX + Math.sin(tau * (life * (1 + hash(s, 3, 11)) + hash(s, 4, 11))) * w * 0.06 * life);
    paint(x, y, 1, life < 0.5 ? 0 : 1);
    if (life < 0.25) paint(x, y + 1, 1, 1); // a short streak while fast
  }
  return { density, ink };
}

const TONE_NAMES_ = ["dark", "mid", "faint"];

function dither({ density, ink }, w, h) {
  const out = { dark: new Uint8Array(w * h), mid: new Uint8Array(w * h), faint: new Uint8Array(w * h) };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (density[i] > BAYER[y & 3][x & 3]) out[TONE_NAMES_[ink[i]]][i] = 1;
    }
  }
  return out;
}

export const DOT = "\u25aa";

// The dot fields themselves, frame by frame (for the test and previews).
export function campfireDots({ w = 112, h = 56, count = 24 } = {}) {
  const frames = [];
  for (let f = 0; f < count; f++) frames.push(dither(scene(w, h, f / count), w, h));
  return { w, h, frames };
}

export const TONE_NAMES = TONE_NAMES_;

// The frames one at a time: Herdr's script engine is far slower than node
// and stops a call that runs too long, so the sidebar works out one frame per
// timer tick. `step()` does the next one and returns true when all are done;
// `result()` then gives what campfireFrames does.
export function campfireBuilder({ w = 112, h = 56, count = 24 } = {}) {
  const lines = Object.fromEntries(TONE_NAMES.map((tone) => [tone, Array.from({ length: h }, () => [])]));
  let next = 0;
  return {
    step() {
      if (next >= count) return true;
      const frame = dither(scene(w, h, next / count), w, h);
      for (const tone of TONE_NAMES) {
        const on = frame[tone];
        for (let y = 0; y < h; y++) {
          let line = "";
          for (let x = 0; x < w; x++) line += on[y * w + x] ? DOT : " ";
          lines[tone][y].push(line.replace(/ +$/, ""));
        }
      }
      return ++next >= count;
    },
    // Each row as { lead, lines }: the spaces every frame of it starts with
    // are taken off and given as `lead` (in dots), so there is less text to
    // lay out; `lines` is one string if the row never changes, else the frames.
    result() {
      const layers = {};
      for (const tone of TONE_NAMES) {
        layers[tone] = lines[tone].map((row) => {
          const filled = row.filter(Boolean);
          const lead = filled.length ? Math.min(...filled.map((line) => line.length - line.trimStart().length)) : 0;
          const cut = row.map((line) => line.slice(lead));
          return { lead, lines: cut.every((line) => line === cut[0]) ? cut[0] : cut };
        });
      }
      return layers;
    },
  };
}

export function campfireFrames(options = {}) {
  const builder = campfireBuilder(options);
  while (!builder.step());
  return builder.result();
}
