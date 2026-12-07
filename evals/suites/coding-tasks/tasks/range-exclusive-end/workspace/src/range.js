/** Integers from start (inclusive) to end (exclusive), stepping by step. */
export function range(start, end, step = 1) {
  const out = [];
  for (let i = start; i <= end; i += step) out.push(i);
  return out;
}
