/**
 * Text rules for number fields (web/src/components/NumberInput.tsx): what may be typed, what it means as a number,
 * and when the typed text still stands for the value the screen holds.
 */

/** Keeps digits and one decimal point (a comma counts as one), so half-typed text like "1." or ".5" survives. */
export function cleanDecimal(text: string): string {
  const [whole, ...rest] = text
    .replace(/,/g, '.')
    .replace(/[^\d.]/g, '')
    .split('.');
  return rest.length ? `${whole}.${rest.join('')}` : whole!;
}

/** The number typed so far; 0 while there isn't one yet ("", ".", "-"). */
export function parseNumber(text: string): number {
  const n = Number(text);
  return Number.isFinite(n) ? n : 0;
}

/** Text for a value, rounded to `digits` decimals when given. */
export function numberText(value: number, digits?: number): string {
  return String(digits == null ? value : Number(value.toFixed(digits)));
}

/** Whether the typed text still means `value`, allowing for rounding from a unit conversion (lb to kg and back). */
export function sameNumber(text: string, value: number): boolean {
  return Math.abs(parseNumber(text) - value) <= 1e-9 * Math.max(1, Math.abs(value));
}
