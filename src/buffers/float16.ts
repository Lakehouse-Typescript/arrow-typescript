// Binary16 uses a five-bit exponent and ten fraction bits. Round directly
// from a JS number so a Float32 intermediate cannot change a halfway case.
export function halfBits(value: number): number {
  if (Number.isNaN(value)) return 0x7e00;
  const sign = value < 0 || Object.is(value, -0) ? 0x8000 : 0;
  const x = Math.abs(value);
  if (x >= 65520) return sign | 0x7c00;
  if (x <= 2 ** -25) return sign;
  let exponent = Math.max(-14, Math.floor(Math.log2(x)));
  if (x < 2 ** exponent && exponent > -14) --exponent;
  const scaled = x * 2 ** (10 - exponent);
  let bits = Math.floor(scaled);
  const fraction = scaled - bits;
  if (fraction > 0.5 || (fraction === 0.5 && (bits & 1))) ++bits;
  return sign | ((exponent + 14) * 1024 + bits);
}

export function halfNumber(bits: number): number {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exponent = (bits >>> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  if (!exponent) return sign * fraction * 2 ** -24;
  return sign * (1024 + fraction) * 2 ** (exponent - 25);
}
