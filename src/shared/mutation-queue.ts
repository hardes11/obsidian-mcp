import type { App, EventRef, TAbstractFile } from "obsidian";

/**
 * Global serialized mutation queue for all vault-mutating MCP tool handlers.
 */
let chain: Promise<void> = Promise.resolve();

export function withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  // Keep the chain alive even if fn rejects; callers handle their own errors.
  chain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Wait for metadataCache to re-resolve the given files after writing them,
 * bounding the wait by `timeoutMs`.
 */
export async function waitForCacheResolve(
  app: App,
  paths: string[],
  timeoutMs = 1500
): Promise<void> {
  if (!paths.length) return;
  const cache = app.metadataCache;
  const pending = new Set(paths);
  const timerApi = typeof window !== "undefined" ? window : globalThis;

  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ref: EventRef | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) timerApi.clearTimeout(timer);
      if (ref) cache.offref(ref);
      resolve();
    };
    ref = cache.on("resolve", (f: TAbstractFile | null) => {
      if (f?.path && pending.has(f.path)) {
        pending.delete(f.path);
        if (pending.size === 0) finish();
      }
    });
    timer = timerApi.setTimeout(finish, timeoutMs);
  });
}
