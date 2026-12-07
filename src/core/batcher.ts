/**
 * Micro-batching (as in DataLoader): items added within a short window, under the same batch key,
 * are handed to one `execute` call, and each caller gets its own result back.
 *
 * Use it to turn many `findOne({ _id })` calls into one `find({ _id: { $in: ids } })`, or many
 * `insertOne` calls into one `insertMany`.
 *
 *   add      O(1) amortized
 *   flush    O(b) for a batch of b items, plus one `execute` call
 *   memory   O(b) per open batch
 *
 * A batch flushes when it reaches `maxSize` or when its window ends, whichever is first. A window of
 * 0 flushes at the end of the current microtask turn: no added latency, but only items added in the
 * same turn are batched.
 */
export interface BatcherOptions<I, R> {
  /** Runs a batch. Must return one result per item, in the same order, or throw to fail them all. */
  execute: (batchKey: string, items: I[]) => Promise<Array<R | Error>>;
  /** How long a batch stays open, in ms. Default 0 (end of the current microtask turn). */
  windowMs?: number | undefined;
  /** Largest batch. Default 100. */
  maxSize?: number | undefined;
  /** Timer (tests). */
  setTimer?: ((fn: () => void, ms: number) => unknown) | undefined;
}

interface Pending<I, R> {
  items: I[];
  resolves: Array<(value: R) => void>;
  rejects: Array<(error: unknown) => void>;
}

export class Batcher<I, R> {
  private readonly execute: BatcherOptions<I, R>['execute'];
  private readonly windowMs: number;
  private readonly maxSize: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly open = new Map<string, Pending<I, R>>();
  private batches = 0;
  private items = 0;

  constructor({ execute, windowMs = 0, maxSize = 100, setTimer = (fn, ms) => setTimeout(fn, ms) }: BatcherOptions<I, R>) {
    if (!(maxSize >= 1)) throw new RangeError('maxSize must be at least 1');
    this.execute = execute;
    this.windowMs = windowMs;
    this.maxSize = maxSize;
    this.setTimer = setTimer;
  }

  /** Adds an item to the open batch for `batchKey` and resolves with its result. */
  add(batchKey: string, item: I): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      let batch = this.open.get(batchKey);
      if (!batch) {
        batch = { items: [], resolves: [], rejects: [] };
        this.open.set(batchKey, batch);
        const scheduled = batch;
        const flushThis = (): void => {
          if (this.open.get(batchKey) === scheduled) void this.flush(batchKey);
        };
        if (this.windowMs > 0) this.setTimer(flushThis, this.windowMs);
        else queueMicrotask(flushThis);
      }
      batch.items.push(item);
      batch.resolves.push(resolve);
      batch.rejects.push(reject);
      if (batch.items.length >= this.maxSize) void this.flush(batchKey);
    });
  }

  /** Items and batches executed so far: items ÷ batches is the average batch size. O(1). */
  stats(): { batches: number; items: number } {
    return { batches: this.batches, items: this.items };
  }

  private async flush(batchKey: string): Promise<void> {
    const batch = this.open.get(batchKey);
    if (!batch) return;
    this.open.delete(batchKey);
    this.batches += 1;
    this.items += batch.items.length;
    try {
      const results = await this.execute(batchKey, batch.items);
      if (results.length !== batch.items.length) throw new Error(`batch returned ${results.length} results for ${batch.items.length} items`);
      for (let i = 0; i < results.length; i += 1) {
        const r = results[i];
        if (r instanceof Error) (batch.rejects[i] as (e: unknown) => void)(r);
        else (batch.resolves[i] as (v: R) => void)(r as R);
      }
    } catch (error) {
      for (const reject of batch.rejects) reject(error);
    }
  }
}
