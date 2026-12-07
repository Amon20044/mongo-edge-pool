/**
 * A FIFO queue with O(1) push and amortized O(1) shift: an array with a moving head, compacted when
 * more than half of it is consumed. Memory O(n) for n queued items.
 *
 * Compaction copies at most the live half, and happens only after at least as many shifts, so the
 * copying cost is charged to those shifts (amortized O(1) each).
 */
export class Fifo<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  /** Items in the queue. O(1). */
  get length(): number {
    return this.items.length - this.head;
  }

  /** Adds to the back. O(1) amortized. */
  push(item: T): void {
    this.items.push(item);
  }

  /** The front item, or undefined. O(1). */
  peek(): T | undefined {
    return this.items[this.head];
  }

  /** Removes and returns the front item, or undefined. Amortized O(1). */
  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.items[this.head] = undefined; // let it be collected
    this.head += 1;
    if (this.head > 64 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  /** Removes front items while `dead(item)` holds (settled waiters). Amortized O(1) per removed item. */
  dropWhile(dead: (item: T) => boolean): void {
    while (this.length > 0 && dead(this.peek() as T)) this.shift();
  }
}
