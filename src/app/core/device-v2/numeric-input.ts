// Use the decimal spelling of the manifest numbers, including an exponent.
// Removing zeroes on both ends lets us compare a draft with its Number
// round trip without rejecting e.g. 0.50 or 5e-1.
export function decimal(raw: string): { digits: string; exponent: number } {
  const [mantissa, power = '0'] = raw.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^-?0*/, '');
  if (!digits) return { digits: '0', exponent: 0 };
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return { digits: (raw.startsWith('-') ? '-' : '') + digits.slice(0, end),
    exponent: Number(power) - fraction.length + digits.length - end };
}

// Integer and floating-point endpoints have different range rules. Callers
// check those separately after a lossless decimal round trip.
export function decimalInput(raw: string): number | undefined {
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return;
  const value = Number(raw);
  if (!Number.isFinite(value)) return;
  const input = decimal(raw), output = decimal(String(value));
  if (input.digits === output.digits && input.exponent === output.exponent) return value;
}
