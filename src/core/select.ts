/**
 * Order statistics without sorting.
 *
 * `selectKth(values, k)` returns the k-th smallest value (0-based) in expected O(n) time and O(1)
 * extra memory (Hoare's quickselect with median-of-three pivots). It reorders `values` in place, so
 * pass a copy if the order matters. Sorting would cost O(n log n).
 */
export function selectKth(values: number[], k: number): number {
  const n = values.length;
  if (n === 0) throw new RangeError('selectKth of an empty array');
  if (!(k >= 0 && k < n)) throw new RangeError(`k=${k} is outside 0…${n - 1}`);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    // Median of three: guards against sorted and reverse-sorted input.
    const mid = lo + ((hi - lo) >> 1);
    if ((values[mid] as number) < (values[lo] as number)) swap(values, mid, lo);
    if ((values[hi] as number) < (values[lo] as number)) swap(values, hi, lo);
    if ((values[hi] as number) < (values[mid] as number)) swap(values, hi, mid);
    const pivot = values[mid] as number;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while ((values[i] as number) < pivot) i += 1;
      while ((values[j] as number) > pivot) j -= 1;
      if (i <= j) {
        swap(values, i, j);
        i += 1;
        j -= 1;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return values[k] as number;
  }
  return values[k] as number;
}

/** The q-quantile (0…1) by the nearest-rank rule, in expected O(n). Reorders `values`. */
export function quantile(values: number[], q: number): number {
  const k = Math.min(values.length - 1, Math.max(0, Math.floor(values.length * q)));
  return selectKth(values, k);
}

function swap(a: number[], i: number, j: number): void {
  const t = a[i] as number;
  a[i] = a[j] as number;
  a[j] = t;
}
