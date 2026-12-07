const UNITS = { h: 3600, m: 60, s: 1 };

/** Parse durations like "1h30m" or "45s" into seconds. */
export function parseDuration(text) {
  const re = /(\d+)([hms])/g;
  let total = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    total = UNITS[m[2]] * Number(m[1]);
  }
  return total;
}
