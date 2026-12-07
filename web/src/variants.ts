/**
 * Restaurant search results often list one menu item once per bread or size: "Beach Club
 * (8-Inch French Bread)", "Beach Club (Unwich)", "Beach Club (16-Inch French Bread)". Those read
 * better as one result with a choice of version than as seven rows.
 */

export interface VariantHit {
  source: string;
  sourceId: string;
  name: string;
  brand: string | null;
  portions: { grams: number; amount: number }[];
  nutrients: { code: string; value: number }[];
}

export interface Variant<H> {
  /** What tells this version apart: "8-Inch French Bread", "Unwich". */
  label: string;
  hit: H;
  /** kcal in the portion the version opens at (its first portion, all of it), when it has one. */
  kcal: number | null;
}

export interface VariantGroup<H> {
  /** The shared name: "Beach Club". */
  name: string;
  brand: string;
  variants: Variant<H>[];
}

/** "Beach Club (8-Inch French Bread)" -> ["Beach Club", "8-Inch French Bread"]; null without a trailing (…). */
export function splitVariant(name: string): [string, string] | null {
  const m = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(name.trim());
  return m ? [m[1]!.trim(), m[2]!.trim()] : null;
}

export function servingKcal(h: VariantHit): number | null {
  const kcal = h.nutrients.find((n) => n.code === 'ENERC_KCAL')?.value;
  const p = h.portions[0];
  if (kcal == null || !p) return null;
  // `grams` is the whole portion ("2 pieces" = 100 g), and picking a version starts at that portion.
  return Math.round((kcal * p.grams) / 100);
}

/**
 * Folds branded hits that share a brand and a base name into one group, in place of the first
 * of them; everything else passes through in order. A lone "Beach Club (Unwich)" stays as it is.
 */
export function groupVariants<H extends VariantHit>(hits: H[]): (H | VariantGroup<H>)[] {
  const key = (h: H) => {
    const split = h.source === 'fatsecret' && h.brand ? splitVariant(h.name) : null;
    return split ? `${h.brand!.toLowerCase()}|${split[0].toLowerCase()}` : null;
  };
  const counts = new Map<string, number>();
  for (const h of hits) {
    const k = key(h);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const groups = new Map<string, VariantGroup<H>>();
  const out: (H | VariantGroup<H>)[] = [];
  for (const h of hits) {
    const k = key(h);
    if (!k || counts.get(k)! < 2) {
      out.push(h);
      continue;
    }
    const [base, label] = splitVariant(h.name)!;
    let g = groups.get(k);
    if (!g) {
      g = { name: base, brand: h.brand!, variants: [] };
      groups.set(k, g);
      out.push(g);
    }
    g.variants.push({ label, hit: h, kcal: servingKcal(h) });
  }
  return out;
}

export const isGroup = <H>(x: H | VariantGroup<H>): x is VariantGroup<H> => !!x && typeof x === 'object' && 'variants' in x;
