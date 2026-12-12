/**
 * Axis math for the Week screen's weight trend chart (web/src/components/Weight.tsx): the y range and gridlines in
 * display units, and sparse date ticks.
 *
 * The y range follows the data but never spans less than a minimum (6 lb or 3 kg), so a pound of water doesn't
 * fill the chart and an 8-week trend isn't squashed flat by a fixed wide window.
 */

const STEPS = [0.5, 1, 2, 5, 10, 20, 50];

/** Y range and gridline values covering `values`, at least `minSpan` tall, snapped outward to a round step. */
export function weightAxis(values: number[], minSpan: number): { lo: number; hi: number; ticks: number[] } {
  const dmin = Math.min(...values);
  const dmax = Math.max(...values);
  const mid = (dmin + dmax) / 2;
  // A little headroom so the extreme weigh-ins don't sit on the frame.
  const half = Math.max(((dmax - dmin) / 2) * 1.1, minSpan / 2);
  const step = STEPS.find((s) => (2 * half) / s <= 4) ?? STEPS[STEPS.length - 1]!;
  const lo = Math.floor((mid - half) / step) * step;
  const hi = Math.ceil((mid + half) / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return { lo, hi, ticks };
}

const DAY = 86_400_000;

/** At most four date ticks (ms), counted back from the last day in whole-day steps (a week or two for longer spans). */
export function dateTicks(x0: number, x1: number): number[] {
  const days = Math.round((x1 - x0) / DAY);
  const every = [1, 2, 3, 7, 14, 28].find((d) => days / d < 4) ?? 28;
  const ticks: number[] = [];
  for (let t = x1; t >= x0; t -= every * DAY) ticks.unshift(t);
  return ticks;
}
