export function median(xs) {
  const s = [...xs].sort();
  return s[Math.floor(s.length / 2)];
}

export function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
