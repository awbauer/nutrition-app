import { describe, expect, it } from 'vitest';
import { cleanDecimal, numberText, parseNumber, sameNumber } from '../web/src/number-text';

describe('number field text', () => {
  it('keeps half-typed decimals as typed', () => {
    for (const t of ['', '1.', '.', '.5', '1.0', '1.05', '0.75']) expect(cleanDecimal(t)).toBe(t);
  });

  it('takes a comma as the decimal point and drops everything else', () => {
    expect(cleanDecimal('1,5')).toBe('1.5');
    expect(cleanDecimal('1.5.2')).toBe('1.52');
    expect(cleanDecimal('-2 oz')).toBe('2');
    expect(cleanDecimal('1e3')).toBe('13');
  });

  it('reads unfinished text as the number so far', () => {
    expect(['', '.', '-', '1.', '.5', '-0.5'].map(parseNumber)).toEqual([0, 0, 0, 1, 0.5, -0.5]);
  });

  it('keeps typed text only while it still means the value', () => {
    expect(sameNumber('1.', 1)).toBe(true);
    expect(sameNumber('', 0)).toBe(true);
    expect(sameNumber('1.5', 42.5)).toBe(false);
    // Typed in pounds, held in kilograms.
    for (let lb = 80; lb < 400; lb += 0.1) expect(sameNumber(lb.toFixed(1), (Number(lb.toFixed(1)) * 0.45359237) / 0.45359237)).toBe(true);
  });

  it('rounds converted values for display', () => {
    expect(numberText(165.34669, 1)).toBe('165.3');
    expect(numberText(-0.5511, 2)).toBe('-0.55');
    expect(numberText(3.52739)).toBe('3.52739');
  });
});
