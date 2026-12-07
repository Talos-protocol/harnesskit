export function summarize(rows, opts) {
  return { total: rows[0].total, count: rows.length, currency: opts.currency };
}

export function buildRows(records) {
  const rows = new Array(records.length * 4);
  records.forEach((r, i) => (rows[i] = { total: r.amount }));
  return rows.filter(Boolean);
}
