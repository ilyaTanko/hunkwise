/**
 * Default cap for mapWithConcurrency callers batching `fs.readFile` calls or
 * `child_process` spawns over a file list — see the function doc below for
 * why a limit is needed at all. 64 is a conservative fraction of typical OS
 * file descriptor limits (e.g. macOS defaults to 256 per process), leaving
 * headroom for whatever else is happening concurrently.
 */
export const DEFAULT_CONCURRENCY = 64;

/**
 * Maps over `items` with at most `limit` concurrent in-flight calls to `fn`.
 *
 * Used anywhere item count can reach into the tens of thousands (e.g. a
 * workspace with a large data/ directory). Unbounded `Promise.all(items.map(...))`
 * for that many concurrent `fs.readFile` calls or `child_process` spawns
 * exhausts OS file descriptor / process limits — observed in practice as
 * `spawn EBADF` and `RangeError: Maximum call stack size exceeded` crashes
 * once a workspace has tens of thousands of files.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}
