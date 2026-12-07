export function toCsv(rows) {
  const header = Object.keys(rows[0] ?? {});
  return [header.join(","), ...rows.map((r) => header.map((h) => r[h]).join(","))].join("\n");
}
