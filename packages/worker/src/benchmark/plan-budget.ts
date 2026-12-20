/** PostgreSQL admits the canonical decimal spelling of JSON numbers, without binary rounding. */
const decimal = (n: number): { units: bigint; scale: number } => {
  const [mantissa, exponent = '0'] = String(n).split('e');
  const [whole, fraction = ''] = mantissa!.split('.');
  return { units: BigInt(whole! + fraction), scale: fraction.length - Number(exponent) };
};

export function coversReservations(cap: number | null, amounts: (number | null)[]): boolean {
  if (cap === null) return true;
  if (amounts.some((n) => n === null)) return false;
  const values = [cap, ...(amounts as number[])].map(decimal);
  const scale = Math.max(...values.map((n) => n.scale));
  const units = values.map((n) => n.units * 10n ** BigInt(scale - n.scale));
  return units.slice(1).reduce((sum, n) => sum + n, 0n) <= units[0]!;
}

/** Compare the conservative token-rate product with the approved decimal USD envelope. */
export function coversTokenPrice(usd: number, tokens: number, rate: number): boolean {
  const cap = decimal(usd);
  const price = decimal(rate);
  const scale = Math.max(cap.scale, price.scale);
  return (
    BigInt(tokens) * price.units * 10n ** BigInt(scale - price.scale) <=
    cap.units * 10n ** BigInt(scale - cap.scale)
  );
}
