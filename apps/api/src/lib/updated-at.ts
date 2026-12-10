/**
 * `updatedAt` is the version the next write is conditional on, so it must
 * change on every write. Now, unless now isn't later than the stored value
 * (two writes in one millisecond, or a clock behind the last writer's): then
 * 1 ms after it.
 */
export function nextUpdatedAt(now: Date, stored: string): string {
  const floor = Date.parse(stored) + 1;
  return new Date(Math.max(now.getTime(), floor)).toISOString();
}
