import { App } from "obsidian";

/**
 * Global serialized mutation queue for all vault-MUTATING MCP tool handlers.
 *
 * Why: tool calls arrive concurrently (SSE /messages dispatches handlers
 * fire-and-forget; /mcp requests run in parallel), and the mutating handlers
 * are read-modify-write over the same files (rename_file link rewriting,
 * vault_write, vault_edit). Two interleaved mutations on one file lose the
 * earlier write (verified live 2026-08-30: two concurrent rename_file calls
 * both rewrote a shared linking note; one link update was silently dropped).
 * Reads are NOT locked — only mutations serialize.
 *
 * The queue is module-level so every tool class (FilesystemTools,
 * RuntimeTools) shares one chain.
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
 * Wait for the metadataCache to re-resolve the given files after we wrote
 * them, so the NEXT queued mutation (e.g. a follow-up rename_file computing
 * affectedFiles from resolvedLinks/getFileCache) observes fresh state instead
 * of a stale snapshot. Bounded: resolves early once every path has fired
 * 'resolve' (or already shows the post-write state is simply unknown), and
 * unconditionally after `timeoutMs`.
 */
export async function waitForCacheResolve(
  app: App,
  paths: string[],
  timeoutMs = 1500
): Promise<void> {
  if (!paths.length) return;
  const cache = app.metadataCache;
  const pending = new Set(paths);

  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: any;
    let ref: any;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ref) cache.offref(ref);
      resolve();
    };
    ref = cache.on("resolve", (f: any) => {
      if (f?.path && pending.has(f.path)) {
        pending.delete(f.path);
        if (pending.size === 0) finish();
      }
    });
    timer = setTimeout(finish, timeoutMs);
  });
}
