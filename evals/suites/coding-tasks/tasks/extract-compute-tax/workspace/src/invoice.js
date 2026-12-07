export function invoiceTotal(lines, rate) {
  const subtotal = lines.reduce((s, l) => s + l.qty * l.price, 0);
  const tax = Math.round(subtotal * rate * 100) / 100;
  return Math.round((subtotal + tax) * 100) / 100;
}
