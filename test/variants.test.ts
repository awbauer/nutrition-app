import { describe, expect, it } from 'vitest';
import { groupVariants, isGroup, servingKcal, splitVariant } from '../web/src/variants';

const hit = (name: string, kcalServing: number, opts: { brand?: string | null; source?: string; grams?: number } = {}) => {
  const grams = opts.grams ?? 300;
  return {
    source: opts.source ?? 'fatsecret',
    sourceId: name,
    name,
    brand: opts.brand === undefined ? 'Sub Shop' : opts.brand,
    portions: [{ grams, amount: 1 }],
    nutrients: [{ code: 'ENERC_KCAL', value: (kcalServing * 100) / grams }],
  };
};

describe('restaurant item versions', () => {
  it('splits a trailing version off the name', () => {
    expect(splitVariant('Beach Club (8-Inch French Bread)')).toEqual(['Beach Club', '8-Inch French Bread']);
    expect(splitVariant('Club Sandwich')).toBeNull();
    expect(splitVariant('Chicken (Grilled) Sandwich')).toBeNull();
  });

  it('folds versions of one item into a group where the first one was, keeping the rest in order', () => {
    const out = groupVariants([
      hit('Club sandwich on wheat', 290, { source: 'usda', brand: null }),
      hit('Beach Club (8-Inch French Bread)', 790),
      hit('Turkey Tom (Unwich)', 300),
      hit('Beach Club (Unwich)', 500),
      hit('Beach Club (8-Inch French Bread)', 760, { brand: 'Other Deli' }),
    ]);
    expect(out.map((x) => (isGroup(x) ? `group:${x.name}` : x.name))).toEqual([
      'Club sandwich on wheat',
      'group:Beach Club',
      'Turkey Tom (Unwich)',
      'Beach Club (8-Inch French Bread)',
    ]);
    const g = out[1]!;
    if (!isGroup(g)) throw new Error('expected a group');
    expect(g.brand).toBe('Sub Shop');
    expect(g.variants.map((v) => [v.label, v.kcal])).toEqual([
      ['8-Inch French Bread', 790],
      ['Unwich', 500],
    ]);
  });

  it('leaves unbranded and USDA rows alone', () => {
    const out = groupVariants([
      hit('Soup (Cup)', 200, { brand: null }),
      hit('Soup (Bowl)', 300, { brand: null }),
      hit('Rice (cooked)', 200, { source: 'usda' }),
      hit('Rice (raw)', 700, { source: 'usda' }),
    ]);
    expect(out.some(isGroup)).toBe(false);
  });

  it('works out a serving from the first portion', () => {
    expect(servingKcal(hit('x', 790))).toBe(790);
    expect(servingKcal({ ...hit('x', 790), portions: [] })).toBeNull();
    // A "2 pieces" portion of 100 g at 300 kcal/100 g opens at 300 kcal, so that's what it shows.
    expect(servingKcal({ ...hit('x', 300, { grams: 100 }), portions: [{ grams: 100, amount: 2 }] })).toBe(300);
  });
});
