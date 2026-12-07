/**
 * A binary min-heap ordered by a numeric key.
 *
 *   push  O(log n)   pop  O(log n)   peek  O(1)   memory O(n)
 *
 * Used with lazy deletion: callers push a new entry when an item's key changes and skip stale
 * entries when they pop them, which avoids the bookkeeping of a decrease-key heap.
 */
export class MinHeap<T> {
  private readonly keys: number[] = [];
  private readonly values: T[] = [];

  /** Entries in the heap, stale ones included. O(1). */
  get size(): number {
    return this.keys.length;
  }

  /** Adds `value` with priority `key` (smaller comes out first). O(log n). */
  push(key: number, value: T): void {
    this.keys.push(key);
    this.values.push(value);
    this.up(this.keys.length - 1);
  }

  /** The smallest key, or undefined when empty. O(1). */
  peekKey(): number | undefined {
    return this.keys[0];
  }

  /** The value with the smallest key, or undefined when empty. O(1). */
  peek(): T | undefined {
    return this.values[0];
  }

  /** Removes and returns the value with the smallest key. O(log n). */
  pop(): T | undefined {
    const n = this.keys.length;
    if (n === 0) return undefined;
    const top = this.values[0] as T;
    const lastKey = this.keys.pop() as number;
    const lastValue = this.values.pop() as T;
    if (n > 1) {
      this.keys[0] = lastKey;
      this.values[0] = lastValue;
      this.down(0);
    }
    return top;
  }

  /** Rebuilds the heap from the entries that satisfy `keep`, in O(n) (Floyd's heapify). */
  filter(keep: (key: number, value: T) => boolean): void {
    let w = 0;
    for (let r = 0; r < this.keys.length; r += 1) {
      const k = this.keys[r] as number;
      const v = this.values[r] as T;
      if (keep(k, v)) {
        this.keys[w] = k;
        this.values[w] = v;
        w += 1;
      }
    }
    this.keys.length = w;
    this.values.length = w;
    for (let i = (w >> 1) - 1; i >= 0; i -= 1) this.down(i);
  }

  private up(i: number): void {
    const keys = this.keys;
    const values = this.values;
    const k = keys[i] as number;
    const v = values[i] as T;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if ((keys[p] as number) <= k) break;
      keys[i] = keys[p] as number;
      values[i] = values[p] as T;
      i = p;
    }
    keys[i] = k;
    values[i] = v;
  }

  private down(i: number): void {
    const keys = this.keys;
    const values = this.values;
    const n = keys.length;
    const k = keys[i] as number;
    const v = values[i] as T;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= n) break;
      const r = l + 1;
      const c = r < n && (keys[r] as number) < (keys[l] as number) ? r : l;
      if ((keys[c] as number) >= k) break;
      keys[i] = keys[c] as number;
      values[i] = values[c] as T;
      i = c;
    }
    keys[i] = k;
    values[i] = v;
  }
}
