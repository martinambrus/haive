/** A median says how many values it stands on, and below five it is greyed. */
export function medianFigure(n: number, hint: string): { hint: string; tone: string } {
  return { hint: `${hint} · n=${n}`, tone: n < 5 ? 'text-neutral-400' : 'text-neutral-100' };
}
