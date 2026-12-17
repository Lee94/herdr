import assert from "node:assert/strict";
import { checkLocalPort, validateRule, startArgs } from "../mods/port-forward/forward.js";

const first = validateRule({ machine: "one", target: "one", mode: "ssh", localPort: "8080", remoteHost: "127.0.0.1", remotePort: "3000" });
const stopped = [{ ...first, localPort: "8080", terminal: null }];
for (const change of [{ machine: "two" }, { remotePort: "4000" }, { remoteHost: "localhost" }]) {
  const second = validateRule({ ...first, ...change, localPort: "08080" });
  assert.throws(() => checkLocalPort(second, stopped), /8080 已分配给 one → 127.0.0.1:3000/);
}
const other = validateRule({ ...first, machine: "two", localPort: "8081" });
checkLocalPort(other, stopped);
checkLocalPort(first, []);
assert.ok(startArgs(first).includes("pf-port-8080"));
assert.ok(startArgs(other).includes("127.0.0.1:8081:127.0.0.1:3000"));
console.log("Port forwarding allocation tests passed");
