import { createHash } from "node:crypto";

// Only explicit client tokens identify retries. Two intentional sends can have
// identical text. Transport ids are routinely reused by different clients.
export function createRequestCache() {
  const cache = new Map();
  return function once(operation, args, execute) {
    const id = args.request_id;
    if (id === undefined) return execute();
    if (typeof id !== "string" || !id.trim() || id.length > 128) {
      throw new Error("request_id 需要 1 至 128 个字符。");
    }
    // Launch and send arguments are scalars and ordered string arrays.
    const signature = createHash("sha256").update(operation)
      .update(JSON.stringify(args, Object.keys(args).sort())).digest("hex");
    const prior = cache.get(id);
    if (prior) {
      if (prior.signature !== signature) throw new Error("request_id 已用于其他参数。新操作请使用新编号。");
      return prior.promise;
    }
    if (cache.size >= 128) throw new Error("防重复请求记录已满，本次操作未执行。请稍后再试。");
    const entry = { signature };
    // A lost reply can leave delivery uncertain. Remember failures too.
    entry.promise = Promise.resolve().then(execute).finally(() => {
      setTimeout(() => cache.delete(id), 5 * 60_000).unref();
    });
    cache.set(id, entry);
    return entry.promise;
  };
}
