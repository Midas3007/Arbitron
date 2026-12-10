/** Fixed-size window of numbers with a median. Used for timing and lag medians. */
export class Rolling {
  private readonly xs: number[] = [];
  constructor(private readonly size = 50) {}
  push(x: number | undefined): void {
    if (x === undefined || !Number.isFinite(x)) return;
    this.xs.push(x);
    if (this.xs.length > this.size) this.xs.shift();
  }
  get count(): number {
    return this.xs.length;
  }
  median(): number | undefined {
    if (!this.xs.length) return undefined;
    const s = [...this.xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  }
}
