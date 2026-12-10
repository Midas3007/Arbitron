/**
 * Measured gas per route type (field notes §2.1). Keeps the last N `receipt.gasUsed` values per
 * route key. Until there are at least `minSamples`, the static/simulated estimate is used; after
 * that, the median, clamped to 0.5x-1.5x of the estimate so one odd fill can't swing a bid.
 */
export class GasTracker {
  private readonly samples = new Map<string, bigint[]>();

  constructor(
    private readonly window = 20,
    private readonly minSamples = 3,
  ) {}

  /** Route key = flash source + venue sequence, e.g. "1:3-5". */
  static routeKey(flashSource: number, venues: readonly number[]): string {
    return `${flashSource}:${venues.join('-')}`;
  }

  record(key: string, gasUsed: bigint): void {
    const s = this.samples.get(key) ?? [];
    s.push(gasUsed);
    while (s.length > this.window) s.shift();
    this.samples.set(key, s);
  }

  estimate(key: string, fallback: bigint): bigint {
    const s = this.samples.get(key);
    if (!s || s.length < this.minSamples) return fallback;
    const sorted = [...s].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2n;
    const lo = fallback / 2n;
    const hi = (fallback * 3n) / 2n;
    return median < lo ? lo : median > hi ? hi : median;
  }

  count(key: string): number {
    return this.samples.get(key)?.length ?? 0;
  }
}
