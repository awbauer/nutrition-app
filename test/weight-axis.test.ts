import { describe, expect, it } from 'vitest';
import { dateTicks, weightAxis } from '../web/src/weight-axis';

describe('weightAxis', () => {
  it('keeps a small change readable without filling the chart', () => {
    const a = weightAxis([198.6, 198.4, 198.2, 198.0, 198.3], 6);
    expect(a.hi - a.lo).toBeGreaterThanOrEqual(6);
    expect(a.hi - a.lo).toBeLessThanOrEqual(10);
    expect(a.lo).toBeLessThanOrEqual(198);
    expect(a.hi).toBeGreaterThanOrEqual(198.6);
    expect(a.ticks).toEqual([194, 196, 198, 200, 202]);
  });

  it('follows a real trend instead of a fixed window', () => {
    const a = weightAxis([210, 206, 203, 199], 6);
    expect(a.lo).toBeLessThanOrEqual(199);
    expect(a.hi).toBeGreaterThanOrEqual(210);
    expect(a.hi - a.lo).toBeLessThanOrEqual(20);
    expect(a.ticks.length).toBeLessThanOrEqual(6);
  });

  it('uses half-step gridlines for kg', () => {
    const a = weightAxis([90.1, 90.3], 3);
    expect(a.ticks.every((v) => (v * 2) % 1 === 0)).toBe(true);
    expect(a.hi - a.lo).toBeGreaterThanOrEqual(3);
  });
});

describe('dateTicks', () => {
  const d = (s: string) => Date.parse(s);
  it('ends on the last day and keeps at most four labels', () => {
    const t = dateTicks(d('2026-10-18'), d('2026-12-12'));
    expect(t[t.length - 1]).toBe(d('2026-12-12'));
    expect(t.length).toBeLessThanOrEqual(4);
    expect(t[0]).toBeGreaterThanOrEqual(d('2026-10-18'));
  });
  it('labels a short span every few days', () => {
    expect(dateTicks(d('2026-12-05'), d('2026-12-12')).length).toBeGreaterThanOrEqual(2);
  });
});
