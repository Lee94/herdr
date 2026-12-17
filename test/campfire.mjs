// The sidebar's campfire (mods/arc-sidebar/campfire.js): its frames are text
// rows of "▪" and spaces, one layer per ink, that never share a dot and move.
import assert from "node:assert/strict";
import { DOT, TONE_NAMES, campfireBuilder, campfireDots, campfireFrames } from "../mods/arc-sidebar/campfire.js";

const size = { w: 104, h: 52, count: 24 };
const { w, h, frames } = campfireDots(size);
assert.equal(frames.length, size.count);

for (const frame of frames) {
  for (let i = 0; i < w * h; i++) {
    const inks = TONE_NAMES.filter((tone) => frame[tone][i]).length;
    assert.ok(inks <= 1, "a dot has at most one ink");
  }
  // The flames: dark dots over the middle of the upper half.
  let flame = 0;
  for (let y = Math.round(h * 0.2); y < h * 0.6; y++) {
    for (let x = Math.round(w * 0.4); x < w * 0.6; x++) flame += frame.dark[y * w + x] + frame.mid[y * w + x];
  }
  assert.ok(flame > 40, "each frame has flames in the middle");
}

// It moves: no two neighbouring frames are the same, the last included.
const same = (a, b) => TONE_NAMES.every((tone) => a[tone].every((v, i) => v === b[tone][i]));
for (let f = 0; f < frames.length; f++) assert.ok(!same(frames[f], frames[(f + 1) % frames.length]), `frame ${f} moves on`);

// The text rows give back the dots: the lead, then "▪" or a space per dot.
const layers = campfireFrames(size);
for (const tone of TONE_NAMES) {
  assert.equal(layers[tone].length, h);
  layers[tone].forEach(({ lead, lines }, y) => {
    const list = Array.isArray(lines) ? lines : Array(size.count).fill(lines);
    assert.equal(list.length, size.count);
    list.forEach((line, f) => {
      assert.match(line, new RegExp(`^[${DOT} ]*$`));
      const row = " ".repeat(lead) + line;
      for (let x = 0; x < w; x++) {
        assert.equal(row[x] === DOT, Boolean(frames[f][tone][y * w + x]), `${tone} row ${y} frame ${f} dot ${x}`);
      }
    });
  });
}

// The step-by-step builder (what the sidebar uses) gives the same rows.
const builder = campfireBuilder(size);
let steps = 0;
while (!builder.step()) steps++;
assert.equal(steps + 1, size.count);
assert.deepEqual(builder.result(), layers);

console.log("campfire tests passed");
