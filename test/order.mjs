import assert from "node:assert/strict";
import { moveTo, orderBy } from "../mods/arc-sidebar/order.js";

const moved = (list, from, to) => {
  const copy = [...list];
  const changed = moveTo(copy, from, to);
  return { copy, changed };
};

// Down: after the target. Up: before it. Onto itself or out of range: nothing.
assert.deepEqual(moved(["a", "b", "c", "d"], 0, 2).copy, ["b", "c", "a", "d"]);
assert.deepEqual(moved(["a", "b", "c", "d"], 3, 1).copy, ["a", "d", "b", "c"]);
assert.deepEqual(moved(["a", "b", "c", "d"], 0, 3).copy, ["b", "c", "d", "a"]);
assert.deepEqual(moved(["a", "b", "c", "d"], 3, 0).copy, ["d", "a", "b", "c"]);
assert.equal(moved(["a", "b"], 1, 1).changed, false);
assert.equal(moved(["a", "b"], -1, 1).changed, false);
assert.equal(moved(["a", "b"], 0, 5).changed, false);

// A machine's workspaces sit among other machines' in one saved list: moving
// within the machine keeps the others where they were.
{
  const list = ["L1", "R1", "L2", "R2", "L3"];
  moveTo(list, 0, 4);
  assert.deepEqual(list, ["R1", "L2", "R2", "L3", "L1"]);
  moveTo(list, 4, 1);
  assert.deepEqual(list, ["R1", "L1", "L2", "R2", "L3"]);
}

// Saved order first, then the rest as they came; this computer is null, saved as "".
const machineKey = (m) => m ?? "";
assert.deepEqual(orderBy([null, "omarchy", "ubuntu"], null, machineKey), [null, "omarchy", "ubuntu"]);
assert.deepEqual(orderBy([null, "omarchy", "ubuntu"], ["ubuntu", "", "omarchy"], machineKey), ["ubuntu", null, "omarchy"]);
assert.deepEqual(orderBy([null, "new", "omarchy", "ubuntu"], ["omarchy", ""], machineKey), ["omarchy", null, "new", "ubuntu"]);
assert.deepEqual(orderBy([null, "omarchy"], ["gone", "omarchy", ""], machineKey), ["omarchy", null]);

console.log("order tests passed");
