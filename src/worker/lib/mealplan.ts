/**
 * Weekly meal plans: the AI nutritionist, working from the coach's advice.
 *
 * The coach (coach.ts) decides what to work on; the planner turns that into a week of meals. Its brief is
 * the coach's own digest of the log (targets, macro reference, streaks, protein per meal) plus the latest
 * coach report's coaching, so the two don't pull in different directions: the plan carries the coaching
 * out, and the coach's next report sees what's coming up on the plan (planForCoach in coach.ts). The plan is
 * optional; coaching that is about following the plan itself (naggingText) is left out of the brief.
 *
 * Familiar meals (the user's recipes, favorites, and meals they've eaten more than once or that hit the
 * protein bar) go to the model with their real logged numbers and how often they were eaten in 60 days.
 * New ideas come back as recipes with ingredients and amounts, and each ingredient is matched like a logged
 * food (matcher.ts), so every number on the plan comes from a food database, never from the model.
 *
 * Logging a planned meal goes through createManual (routes/intake.ts); saving a new recipe goes through
 * saveRecipe (recipes.ts). Plans are written in the background (queue, or waitUntil without one):
 * matching a week of new ingredients takes a while. Routes: routes/mealplan.ts; screen: web MealPlan.tsx.
 */
import type { Env, User } from '../env';
import { extractJson, gatewayOpts, isCapacityError, modelOptions, responseText } from './ai';
import { BIG_MEAL_KCAL, COACH_FALLBACK_MODEL, COACH_MODEL, coachDigest, naggingText, type CoachReport, type Digest } from './coach';
import { addDays, isDate, logDate } from './dates';
import { listFavorites } from './favorites';
import { getFood, normName, type FoodRecord } from './foods';
import { chunks, HttpError, newId } from './ids';
import { MEAL_TYPES, type ItemRef, type MealType } from './intake';
import { matchFood } from './matcher';
import { round } from './nutrients';
import { listRecipes } from './recipes';
import { getSettings } from './settings';
import { toGrams } from './units';

export const PLAN_PROMPT_VERSION = 'plan-v2';
export const PLAN_DAYS = 7;
/** A pending plan older than this died with its worker: shown as failed, and a new one can start. */
export const STALE_PLAN_MINUTES = 15;
/** Nutrients a plan adds up and shows. */
export const PLAN_NUTRIENTS = ['ENERC_KCAL', 'PROCNT', 'FAT', 'CHOCDF', 'FIBTG'] as const;
const MATCH_CONCURRENCY = 6;

export type Variety = 'familiar' | 'balanced' | 'adventurous';
/** How many new recipes each variety asks for. Balanced is the default: most of the week stays familiar. */
export const NEW_RECIPES: Record<Variety, [number, number]> = { familiar: [1, 2], balanced: [2, 4], adventurous: [4, 6] };

type Macros = Record<string, number>;

export interface PlanOptions {
  variety: Variety;
  /** The user's own notes: dislikes, allergies, schedule. */
  request: string | null;
}

/** Something the user already eats, as the model sees it (id) and as logging it adds it (items). */
export interface Familiar {
  id: string;
  kind: 'recipe' | 'favorite' | 'meal';
  name: string;
  /** Meal types it was eaten as (meals only). */
  eaten_as: MealType[];
  items: ItemRef[];
  nutrients: Macros;
  times_60d: number;
}

export interface PlanBrief {
  start_date: string;
  dates: { date: string; weekday: string }[];
  targets: Record<string, number>;
  macro_reference: Digest['macro_reference'];
  coach: { report_date: string; headline: string; summary: string; coaching: CoachReport['coaching']; watch: string[] } | null;
  streaks: Digest['streaks'];
  usual_meals: { days_logged_30d: number; meal_days_30d: Record<string, number>; protein_per_meal_30d: Digest['plans']['protein_per_meal_30d'] };
  top_foods_month: string[];
  top_fat_sources_week: Digest['plans']['top_fat_sources_week'];
  familiar: (Omit<Familiar, 'items' | 'nutrients'> & { portion: string[]; kcal: number; protein: number; fat: number; carbs: number; fiber: number })[];
  variety: { level: Variety; new_recipes: [number, number] };
  request: string | null;
}

// ---------- what the user already eats ----------

const sum = (into: Macros, add: Macros, k = 1) => {
  for (const c of PLAN_NUTRIENTS) into[c] = (into[c] ?? 0) + (add[c] ?? 0) * k;
  return into;
};
const rounded = (m: Macros): Macros => Object.fromEntries(PLAN_NUTRIENTS.map((c) => [c, round(m[c] ?? 0)]));
/** A food's plan nutrients for `grams` of it. */
export function foodMacros(food: FoodRecord, grams: number): Macros {
  const out: Macros = {};
  for (const c of PLAN_NUTRIENTS) out[c] = ((food.nutrients.find((n) => n.code === c)?.value ?? 0) * grams) / 100;
  return out;
}

const amountText = (r: { amount: number; unit: string; display_name?: string }) => `${round(r.amount, 2)} ${r.unit} ${r.display_name ?? ''}`.trim();

/**
 * Recipes, favorites and repeated meals from the last 60 days, with real numbers. Meals: eaten at least
 * twice, or once if they hit the protein bar; everyday-sized (≤ BIG_MEAL_KCAL); the latest version of each.
 */
export async function familiarMeals(db: D1Database, userId: string, today: string, proteinBar: number): Promise<Familiar[]> {
  const [recipes, favorites, rowsRes] = await Promise.all([
    listRecipes(db, userId),
    listFavorites(db, userId),
    db
      .prepare(
        `SELECT i.id AS intake_id, i.log_date, i.meal_type, ci.food_id, ci.display_name, ci.amount_value, ci.amount_unit, ci.grams,
           SUM(CASE WHEN n.nutrient_code = 'ENERC_KCAL' THEN n.value END) AS kcal,
           SUM(CASE WHEN n.nutrient_code = 'PROCNT' THEN n.value END) AS protein,
           SUM(CASE WHEN n.nutrient_code = 'FAT' THEN n.value END) AS fat,
           SUM(CASE WHEN n.nutrient_code = 'CHOCDF' THEN n.value END) AS carbs,
           SUM(CASE WHEN n.nutrient_code = 'FIBTG' THEN n.value END) AS fiber
         FROM nutrition_intake i JOIN consumed_item ci ON ci.intake_id = i.id
         LEFT JOIN intake_nutrient n ON n.consumed_item_id = ci.id
         WHERE i.user_id = ? AND i.status = 'completed' AND i.log_date BETWEEN ? AND ? AND ci.food_id IS NOT NULL
         GROUP BY ci.id ORDER BY i.occurrence_at DESC, ci.position`,
      )
      .bind(userId, addDays(today, -59), today)
      .all<{
        intake_id: string;
        log_date: string;
        meal_type: MealType;
        food_id: string;
        display_name: string;
        amount_value: number;
        amount_unit: string;
        grams: number;
        kcal: number | null;
        protein: number | null;
        fat: number | null;
        carbs: number | null;
        fiber: number | null;
      }>(),
  ]);
  const out: Familiar[] = [];

  const recipeIds = new Set<string>();
  recipes.slice(0, 15).forEach((r, i) => {
    recipeIds.add(r.id);
    out.push({
      id: `r${i + 1}`,
      kind: 'recipe',
      name: r.name,
      eaten_as: [],
      items: [{ food_id: r.id, amount: 1, unit: 'serving', display_name: r.name }],
      nutrients: Object.fromEntries(PLAN_NUTRIENTS.map((c) => [c, r.per_serving[c] ?? 0])),
      times_60d: r.times_logged,
    });
  });

  // How many meals in the window had each food: a favorite's times_60d, so the planner can favor the ones in use.
  const mealsWith = new Map<string, Set<string>>();
  for (const r of rowsRes.results) mealsWith.set(r.food_id, (mealsWith.get(r.food_id) ?? new Set()).add(r.intake_id));

  let f = 0;
  for (const fav of favorites.slice(0, 20)) {
    const food = await getFood(db, userId, fav.food_id);
    if (!food) continue;
    out.push({
      id: `f${++f}`,
      kind: 'favorite',
      name: fav.name,
      eaten_as: [],
      items: [{ food_id: fav.food_id, amount: fav.amount, unit: fav.unit, grams: fav.grams, display_name: fav.name }],
      nutrients: foodMacros(food, fav.grams),
      times_60d: mealsWith.get(fav.food_id)?.size ?? 0,
    });
  }

  // Meals: group by meal type and the set of foods in them; rows come newest first, so the first meal seen is the latest.
  const meals = new Map<string, { rows: typeof rowsRes.results; type: MealType }>();
  for (const r of rowsRes.results) {
    const m = meals.get(r.intake_id) ?? { rows: [], type: r.meal_type };
    m.rows.push(r);
    meals.set(r.intake_id, m);
  }
  const groups = new Map<string, { type: MealType; rows: typeof rowsRes.results; times: number; nutrients: Macros }>();
  for (const m of meals.values()) {
    const key = `${m.type}|${m.rows
      .map((r) => normName(r.display_name))
      .sort()
      .join('|')}`;
    const g = groups.get(key);
    if (g) {
      g.times++;
      continue;
    }
    const nutrients: Macros = {};
    for (const r of m.rows) sum(nutrients, { ENERC_KCAL: r.kcal ?? 0, PROCNT: r.protein ?? 0, FAT: r.fat ?? 0, CHOCDF: r.carbs ?? 0, FIBTG: r.fiber ?? 0 });
    groups.set(key, { type: m.type, rows: m.rows, times: 1, nutrients });
  }
  const byType = new Map<MealType, Familiar[]>();
  let n = 0;
  for (const g of [...groups.values()].sort((a, b) => b.times - a.times)) {
    const kcal = g.nutrients.ENERC_KCAL ?? 0;
    if (kcal < 50 || kcal > BIG_MEAL_KCAL || g.rows.length > 8) continue;
    if (g.times < 2 && (g.nutrients.PROCNT ?? 0) < (g.type === 'snack' ? proteinBar / 2 : proteinBar)) continue;
    // A meal that is just one recipe is already listed as that recipe.
    if (g.rows.length === 1 && recipeIds.has(g.rows[0]!.food_id)) continue;
    const list = byType.get(g.type) ?? [];
    if (list.length >= (g.type === 'snack' ? 4 : 6)) continue;
    list.push({
      id: `m${++n}`,
      kind: 'meal',
      name: g.rows.map((r) => r.display_name).join(', '),
      eaten_as: [g.type],
      items: g.rows.map((r) => ({ food_id: r.food_id, amount: r.amount_value, unit: r.amount_unit, grams: r.grams, display_name: r.display_name })),
      nutrients: g.nutrients,
      times_60d: g.times,
    });
    byType.set(g.type, list);
  }
  for (const t of MEAL_TYPES) out.push(...(byType.get(t) ?? []));
  return out.map((x) => ({ ...x, nutrients: rounded(x.nutrients) }));
}

/** Everything the planner looks at: the coach's digest and latest coaching, and what the user already eats. */
export async function planBrief(
  db: D1Database,
  user: User,
  today: string,
  start: string,
  opts: PlanOptions,
): Promise<{ brief: PlanBrief; familiar: Familiar[]; coachDate: string | null }> {
  // The last full day, as the nightly coach report sees it.
  const digest = await coachDigest(db, user, addDays(today, -1));
  const familiar = await familiarMeals(db, user.id, today, digest.plans.protein_bar_g);
  // The latest report from the last week: older advice may no longer fit.
  const rep = await db
    .prepare(`SELECT log_date, report_json FROM coach_report WHERE user_id = ? AND status = 'ready' AND log_date >= ? ORDER BY log_date DESC LIMIT 1`)
    .bind(user.id, addDays(today, -7))
    .first<{ log_date: string; report_json: string }>();
  const stored = rep ? (JSON.parse(rep.report_json) as CoachReport) : null;
  // Older reports could nag about following the last plan; that isn't food advice, and planning around it
  // gave a week "restarting the untouched plan".
  const report = stored && {
    ...stored,
    headline: naggingText(stored.headline) ? '' : stored.headline,
    summary: naggingText(stored.summary) ? '' : stored.summary,
    coaching: stored.coaching.filter((c) => !naggingText(c.title) && !naggingText(c.detail)),
    watch: stored.watch.filter((w) => !naggingText(w)),
  };
  const dates = Array.from({ length: PLAN_DAYS }, (_, i) => {
    const date = addDays(start, i);
    return { date, weekday: new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }) };
  });
  const brief: PlanBrief = {
    start_date: start,
    dates,
    targets: digest.targets,
    macro_reference: digest.macro_reference,
    coach: report && rep ? { report_date: rep.log_date, headline: report.headline, summary: report.summary, coaching: report.coaching, watch: report.watch } : null,
    streaks: digest.streaks,
    usual_meals: { days_logged_30d: digest.month.days_logged, meal_days_30d: digest.month.meal_days, protein_per_meal_30d: digest.plans.protein_per_meal_30d },
    top_foods_month: digest.top_foods_month.slice(0, 10).map((t) => t.name),
    top_fat_sources_week: digest.plans.top_fat_sources_week,
    familiar: familiar.map(({ items, nutrients, ...f }) => ({
      ...f,
      portion: items.map(amountText),
      kcal: Math.round(nutrients.ENERC_KCAL ?? 0),
      protein: Math.round(nutrients.PROCNT ?? 0),
      fat: Math.round(nutrients.FAT ?? 0),
      carbs: Math.round(nutrients.CHOCDF ?? 0),
      fiber: Math.round(nutrients.FIBTG ?? 0),
    })),
    variety: { level: opts.variety, new_recipes: NEW_RECIPES[opts.variety] },
    request: opts.request,
  };
  return { brief, familiar, coachDate: rep?.log_date ?? null };
}

// ---------- the model ----------

export const PLAN_SYSTEM = `You are a nutritionist inside a personal food-logging app, working alongside the app's coach. The coach
reads the log every day and decides what this person should work on; you turn that into a concrete week of meals they will
actually eat. You get a JSON brief: the dates to plan, daily targets (nutrient codes: ENERC_KCAL kcal, PROCNT protein g,
CHOCDF carbs g, FAT fat g, FIBTG fiber g), macro_reference (the ranges to judge macros by), the coach's latest report, problem
streaks, how they usually eat, and "familiar": meals, recipes and favorites they already eat, each with an id and its real
numbers from their log.

How to plan:
- The plan is optional: a week of good options they can pick from when they feel like it. Write it that way, never as
  orders ("restart", "every single day", "as prescribed"), and never mention earlier plans or whether they were used.
- The coach's coaching is your brief. Every coaching step about food must show up in the plan (for "get more protein at
  breakfast", breakfasts that do it). Never contradict the coach or give different advice. With no coach report, work
  from streaks and targets.
- Hit the targets: each day's planned calories within about 10% of ENERC_KCAL, and protein at PROCNT or up to about 15%
  over it, when set; piling on far more protein than the target isn't the goal. Judge macros against macro_reference
  only. Familiar items' numbers are exact; estimate your new recipes sensibly.
- Mix old and new: build most meals from "familiar" by id, favoring what they eat most (times_60d). Add new recipes, as many as
  variety.new_recipes says (min, max). New recipes stay close to what they already eat (same cuisines, ingredients,
  effort) and each one solves something the coach raised. A dinner recipe can make 2-4 servings and come back as a later
  lunch: use its key again.
- Plan the meals they actually eat (usual_meals.meal_days_30d counts the days each meal was logged out of
  days_logged_30d). If they rarely log breakfast, don't force one. Add a snack only when a day needs it to hit targets.
- Variety: no familiar meal more than 3 times in the week, and no identical dinners on consecutive days unless planned
  leftovers.
- "request" is the person's own notes (dislikes, allergies, schedule): it outranks everything else.
- No medical advice, supplements or extreme diets. Plain words.

New recipes' ingredients are looked up in food databases for their numbers, so name each as a database would ("chicken
breast, raw", "brown rice, cooked", "olive oil", "greek yogurt, plain, nonfat"). Amounts are for the whole recipe (all
servings), in g, ml or a household unit (cup, tbsp, tsp, piece, slice, can, clove). kcal_per_100g is your rough estimate,
used only as a sanity check.

Return ONLY a JSON object:
{
  "focus": "1-2 sentences: what this week is built around, naming the coach's advice it carries out",
  "new_recipes": [{"key": "n1", "name": "short name", "description": "one line", "servings": 2,
    "steps": ["3-6 short steps"],
    "ingredients": [{"name": "chicken breast, raw", "amount": 400, "unit": "g", "kcal_per_100g": 120}]}],
  "days": [{"date": "YYYY-MM-DD", "meals": [{"meal_type": "breakfast", "use": [{"id": "m3", "servings": 1}],
    "why": "under 100 characters: the reason, from their data or the coach's advice"}]}]
}
"use" lists 1-3 things eaten together: familiar ids (r…, f…, m…) or new recipe keys. "servings" is portions of a recipe,
or multiples of a favorite's or familiar meal's usual amount; usually 1. meal_type is breakfast, lunch, dinner or snack.`;

export interface DraftRecipe {
  key: string;
  name: string;
  description: string;
  servings: number;
  steps: string[];
  ingredients: { name: string; amount: number; unit: string; kcal_per_100g?: number }[];
}
export interface DraftMeal {
  meal_type: MealType;
  use: { id: string; servings: number }[];
  why: string;
}
export interface PlanDraft {
  focus: string;
  new_recipes: DraftRecipe[];
  days: { date: string; meals: DraftMeal[] }[];
}

export class PlanOutputError extends Error {}

const str = (x: unknown, max: number) => (typeof x === 'string' ? x.trim().slice(0, max) : '');
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : typeof x === 'string' && x.trim() && Number.isFinite(Number(x)) ? Number(x) : NaN);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * The model's plan, kept to what can be built: known ids and recipe keys only, dates in the plan,
 * sane amounts. Recipes nothing uses are dropped. Throws PlanOutputError when too little is left.
 */
export function validatePlan(raw: unknown, brief: Pick<PlanBrief, 'dates' | 'familiar'>): PlanDraft {
  const o = extractJson(raw) as Record<string, any> | null;
  if (!o || !Array.isArray(o.days)) throw new PlanOutputError('days are required');
  const recipes = new Map<string, DraftRecipe>();
  for (const r of Array.isArray(o.new_recipes) ? o.new_recipes.slice(0, 10) : []) {
    const key = str(r?.key, 20);
    const name = str(r?.name, 120);
    if (!key || !name || recipes.has(key) || brief.familiar.some((f) => f.id === key)) continue;
    const ingredients = (Array.isArray(r.ingredients) ? r.ingredients : [])
      .map((i: any) => ({ name: str(i?.name, 120), amount: num(i?.amount), unit: str(i?.unit, 20), kcal: num(i?.kcal_per_100g) }))
      .filter((i: { name: string; amount: number; unit: string }) => i.name && i.unit && i.amount > 0 && i.amount <= 100000)
      .slice(0, 20)
      .map((i: { name: string; amount: number; unit: string; kcal: number }) => ({
        name: i.name,
        amount: i.amount,
        unit: i.unit,
        ...(i.kcal >= 0 && i.kcal <= 900 ? { kcal_per_100g: i.kcal } : {}),
      }));
    if (!ingredients.length) continue;
    const servings = num(r.servings);
    recipes.set(key, {
      key,
      name,
      description: str(r.description, 200),
      servings: servings >= 1 ? Math.min(12, Math.round(servings)) : 1,
      steps: (Array.isArray(r.steps) ? r.steps : [])
        .map((s: unknown) => str(s, 300))
        .filter(Boolean)
        .slice(0, 8),
      ingredients,
    });
  }
  const known = new Set([...brief.familiar.map((f) => f.id), ...recipes.keys()]);
  const dates = new Set(brief.dates.map((d) => d.date));
  const days = new Map<string, DraftMeal[]>();
  for (const d of o.days) {
    const date = str(d?.date, 10);
    if (!dates.has(date) || days.has(date)) continue;
    const meals: DraftMeal[] = [];
    for (const m of Array.isArray(d.meals) ? d.meals : []) {
      if (!MEAL_TYPES.includes(m?.meal_type)) continue;
      const use = (Array.isArray(m.use) ? m.use : [])
        .map((u: any) => (typeof u === 'string' ? { id: u, servings: 1 } : { id: str(u?.id, 20), servings: num(u?.servings) }))
        .filter((u: { id: string }) => known.has(u.id))
        .slice(0, 3)
        .map((u: { id: string; servings: number }) => ({ id: u.id, servings: u.servings > 0 ? round(clamp(u.servings, 0.25, 4), 2) : 1 }));
      if (use.length) meals.push({ meal_type: m.meal_type, use, why: str(m.why, 160) });
    }
    if (meals.length) days.set(date, meals.slice(0, 6));
  }
  if (days.size < Math.ceil(brief.dates.length / 2)) throw new PlanOutputError(`only ${days.size} of ${brief.dates.length} days could be used`);
  const used = new Set([...days.values()].flatMap((ms) => ms.flatMap((m) => m.use.map((u) => u.id))));
  return {
    focus: str(o.focus, 400),
    new_recipes: [...recipes.values()].filter((r) => used.has(r.key)),
    days: brief.dates.filter((d) => days.has(d.date)).map((d) => ({ date: d.date, meals: days.get(d.date)! })),
  };
}

async function writePlan(env: Env, model: string, brief: PlanBrief): Promise<PlanDraft> {
  let last: unknown;
  let feedback: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [{ role: 'system', content: PLAN_SYSTEM }, { role: 'user', content: JSON.stringify(brief) }, ...(feedback ? [{ role: 'user', content: feedback }] : [])];
    const r = await env.AI.run(
      model as Parameters<Ai['run']>[0],
      // A week of meals plus recipes is longer than a coach report.
      { messages, temperature: 0.6, response_format: { type: 'json_object' }, ...modelOptions(model), max_tokens: 12000 } as never,
      gatewayOpts(env) as never,
    );
    try {
      return validatePlan(responseText(r), brief);
    } catch (e) {
      last = e;
      if (!(e instanceof PlanOutputError) && !(e instanceof SyntaxError)) throw e;
      feedback = `Your previous answer could not be used (${(e as Error).message}). Reply with the JSON object only, planning every date with ids from "familiar" or your new_recipes keys.`;
    }
  }
  throw last;
}

// ---------- numbers from food databases ----------

export interface PlanIngredient {
  display_name: string;
  /** Null when no food database had it: listed so the recipe is complete, but left out of every number. */
  food_id: string | null;
  food_name: string | null;
  amount: number;
  unit: string;
  grams: number | null;
}

/** Matched ingredients only, as item references: what a planned recipe logs or saves. */
export const ingredientRefs = (ings: PlanIngredient[]): ItemRef[] =>
  ings.flatMap((i) => (i.food_id && i.grams ? [{ food_id: i.food_id, amount: i.amount, unit: i.unit, grams: i.grams, display_name: i.display_name }] : []));

/**
 * Match every new ingredient to a food (once per name across the plan) and weigh it. The model's
 * kcal_per_100g only steers the matcher's plausibility check: when the matcher falls back to an estimate,
 * the ingredient stays unmatched rather than letting the model's number into the plan.
 */
export async function resolveIngredients(env: Env, userId: string, recipes: DraftRecipe[]): Promise<Map<string, { ingredients: PlanIngredient[]; totals: Macros }>> {
  const names = [...new Map(recipes.flatMap((r) => r.ingredients.map((i) => [normName(i.name), i] as const))).values()];
  const matched = new Map<string, FoodRecord | null>();
  for (const part of chunks(names, MATCH_CONCURRENCY))
    await Promise.all(
      part.map(async (i) => {
        try {
          const m = await matchFood(env, userId, {
            name: i.name,
            search_terms: [i.name],
            ...(i.kcal_per_100g != null ? { estimate_per_100g: { kcal: i.kcal_per_100g } } : {}),
          });
          matched.set(normName(i.name), m.via === 'estimate' ? null : m.food);
        } catch (e) {
          console.warn('meal plan: ingredient not matched', i.name, (e as Error).message);
          matched.set(normName(i.name), null);
        }
      }),
    );
  const out = new Map<string, { ingredients: PlanIngredient[]; totals: Macros }>();
  for (const r of recipes) {
    const ingredients: PlanIngredient[] = [];
    const totals: Macros = {};
    for (const i of r.ingredients) {
      const food = matched.get(normName(i.name));
      const grams = food ? toGrams(i.amount, i.unit, { ...food, name: [i.name, food.name] }).grams : 0;
      if (!food || !(grams > 0)) {
        ingredients.push({ display_name: i.name, food_id: null, food_name: null, amount: i.amount, unit: i.unit, grams: null });
        continue;
      }
      ingredients.push({ display_name: i.name, food_id: food.id, food_name: food.name, amount: i.amount, unit: i.unit, grams: round(grams, 1) });
      sum(totals, foodMacros(food, grams));
    }
    // A recipe with nothing matched has no numbers at all: drop it (and the meals using it).
    if (ingredients.some((i) => i.food_id)) out.set(r.key, { ingredients, totals });
  }
  return out;
}

/** A planned meal's parts: familiar items to log as they are, or a portion of one of the plan's new recipes. */
export type Component =
  | { kind: 'familiar'; source: Familiar['kind']; name: string; times_60d: number; servings: number; items: ItemRef[] }
  | { kind: 'recipe'; recipe_id: string; name: string; servings: number };

const scaled = (items: ItemRef[], k: number): ItemRef[] =>
  items.map((it) => ({ ...it, amount: round(it.amount * k, 3), ...(it.grams != null ? { grams: round(it.grams * k, 1) } : {}) }));

// ---------- storage ----------

/** Start a plan: one pending per user at a time (an abandoned one counts as gone after STALE_PLAN_MINUTES). */
export async function createPlan(db: D1Database, userId: string, start: string, opts: PlanOptions): Promise<string> {
  const id = newId();
  const r = await db
    .prepare(
      `INSERT INTO meal_plan (id, user_id, start_date, days, status, attempts, options_json)
       SELECT ?, ?, ?, ?, 'pending', 0, ?
       WHERE NOT EXISTS (SELECT 1 FROM meal_plan WHERE user_id = ? AND status = 'pending'
         AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${STALE_PLAN_MINUTES} minutes'))`,
    )
    .bind(id, userId, start, PLAN_DAYS, JSON.stringify(opts), userId)
    .run();
  if (!r.meta.changes) throw new HttpError(409, 'a meal plan is already being drafted');
  return id;
}

export interface PlanJobMessage {
  kind: 'meal_plan';
  planId: string;
  userId: string;
}

/** Hand the plan to the queue, or run it in this request's background (inline when there's no context, as in tests). */
export async function enqueuePlan(env: Env, msg: PlanJobMessage, waitUntil?: (p: Promise<unknown>) => void): Promise<void> {
  if (env.JOBS) {
    await env.JOBS.send(msg);
    return;
  }
  const p = processPlan(env, msg, true).catch((e) => console.error('meal plan job failed', e));
  if (waitUntil) waitUntil(p);
  else await p;
}

/**
 * Write one pending plan: brief, model, ingredient matching, then the rows. Idempotent (does nothing
 * unless the plan is still pending). On failure records the error when `final`, else rethrows for a retry.
 */
export async function processPlan(env: Env, msg: PlanJobMessage, final: boolean): Promise<'done' | 'skipped'> {
  const db = env.DB;
  const row = await db
    .prepare(
      `SELECT p.status, p.start_date, p.options_json, u.id AS uid, u.access_sub, u.email, u.timezone
       FROM meal_plan p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND p.user_id = ?`,
    )
    .bind(msg.planId, msg.userId)
    .first<{ status: string; start_date: string; options_json: string | null; uid: string; access_sub: string; email: string | null; timezone: string }>();
  if (!row || row.status !== 'pending') return 'skipped';
  const user: User = { id: row.uid, access_sub: row.access_sub, email: row.email, timezone: row.timezone };
  const opts: PlanOptions = row.options_json ? JSON.parse(row.options_json) : { variety: 'balanced', request: null };
  await db.prepare('UPDATE meal_plan SET attempts = attempts + 1 WHERE id = ?').bind(msg.planId).run();
  try {
    const s = await getSettings(db, user.id);
    const today = logDate(new Date().toISOString(), user.timezone, s.day_cutoff);
    const { brief, familiar, coachDate } = await planBrief(db, user, today, row.start_date, opts);
    let model = COACH_MODEL;
    let draft: PlanDraft;
    try {
      draft = await writePlan(env, model, brief);
    } catch (e) {
      if (!isCapacityError(e) && !(e instanceof PlanOutputError)) throw e;
      console.warn('meal plan model failed, falling back', (e as Error).message);
      model = COACH_FALLBACK_MODEL;
      draft = await writePlan(env, model, brief);
    }
    await storePlan(env, user, msg.planId, draft, familiar, brief, model, coachDate);
    return 'done';
  } catch (e) {
    console.error('meal plan failed', msg.planId, e);
    if (!final) throw e;
    await db
      .prepare(`UPDATE meal_plan SET status = 'failed', error = ? WHERE id = ? AND status = 'pending'`)
      .bind(String((e as Error).message ?? e).slice(0, 300), msg.planId)
      .run();
    return 'done';
  }
}

async function storePlan(env: Env, user: User, planId: string, draft: PlanDraft, familiar: Familiar[], brief: PlanBrief, model: string, coachDate: string | null) {
  const db = env.DB;
  const resolved = await resolveIngredients(env, user.id, draft.new_recipes);
  // First statement: aborts the whole batch (status would be NULL) unless the plan is still pending, so a
  // redelivered job that got this far after another finished can't add a second set of meals.
  const stmts: D1PreparedStatement[] = [db.prepare(`UPDATE meal_plan SET status = CASE WHEN status = 'pending' THEN status END WHERE id = ?`).bind(planId)];
  const recipeRows = new Map<string, { id: string; name: string; servings: number; totals: Macros }>();
  for (const r of draft.new_recipes) {
    const res = resolved.get(r.key);
    if (!res) continue; // nothing matched: meals using it are dropped below
    const id = newId();
    recipeRows.set(r.key, { id, name: r.name, servings: r.servings, totals: res.totals });
    stmts.push(
      db
        .prepare(`INSERT INTO meal_plan_recipe (id, plan_id, user_id, name, description, servings, steps_json, ingredients_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, planId, user.id, r.name, r.description || null, r.servings, JSON.stringify(r.steps), JSON.stringify(res.ingredients)),
    );
  }
  const fam = new Map(familiar.map((f) => [f.id, f]));
  let meals = 0;
  for (const d of draft.days) {
    d.meals.forEach((m, position) => {
      const components: Component[] = [];
      const nutrients: Macros = {};
      for (const u of m.use) {
        const f = fam.get(u.id);
        const r = recipeRows.get(u.id);
        if (f) {
          components.push({ kind: 'familiar', source: f.kind, name: f.name, times_60d: f.times_60d, servings: u.servings, items: scaled(f.items, u.servings) });
          sum(nutrients, f.nutrients, u.servings);
        } else if (r) {
          components.push({ kind: 'recipe', recipe_id: r.id, name: r.name, servings: u.servings });
          sum(nutrients, r.totals, u.servings / r.servings);
        }
      }
      if (!components.length) return;
      meals++;
      stmts.push(
        db
          .prepare(
            `INSERT INTO meal_plan_meal (id, plan_id, user_id, log_date, meal_type, position, title, why, is_new, components_json, nutrients_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            newId(),
            planId,
            user.id,
            d.date,
            m.meal_type,
            position,
            components
              .map((c) => c.name)
              .join(' + ')
              .slice(0, 200),
            m.why || null,
            components.some((c) => c.kind === 'recipe') ? 1 : 0,
            JSON.stringify(components),
            JSON.stringify(rounded(nutrients)),
          ),
      );
    });
  }
  if (!meals) throw new PlanOutputError('no planned meal could be built');
  stmts.push(
    db
      .prepare(
        `UPDATE meal_plan SET status = 'ready', model = ?, prompt_version = ?, brief_json = ?, focus = ?, targets_json = ?, coach_report_date = ?, error = NULL
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(model, PLAN_PROMPT_VERSION, JSON.stringify(brief), draft.focus || null, JSON.stringify(brief.targets), coachDate, planId),
  );
  await db.batch(stmts);
}

// ---------- reading ----------

export interface PlanRecipeView {
  id: string;
  name: string;
  description: string | null;
  servings: number;
  steps: string[];
  ingredients: PlanIngredient[];
  per_serving: Macros;
  saved_recipe_id: string | null;
}
export interface PlanMealView {
  id: string;
  log_date: string;
  meal_type: MealType;
  title: string;
  why: string | null;
  is_new: boolean;
  components: Component[];
  nutrients: Macros;
  logged: { intake_id: string; at: string } | null;
}
export interface PlanView {
  id: string;
  start_date: string;
  end_date: string;
  status: 'pending' | 'ready' | 'failed';
  created_at: string;
  error: string | null;
  options: PlanOptions | null;
  focus: string | null;
  coach: { report_date: string; headline: string } | null;
  targets: Record<string, number>;
  recipes: PlanRecipeView[];
  days: { date: string; totals: Macros; meals: PlanMealView[] }[];
}

interface PlanRow {
  id: string;
  start_date: string;
  days: number;
  status: PlanView['status'];
  created_at: string;
  error: string | null;
  options_json: string | null;
  focus: string | null;
  targets_json: string | null;
  coach_report_date: string | null;
}

const stale = (r: { status: string; created_at: string }) => r.status === 'pending' && Date.parse(r.created_at) < Date.now() - STALE_PLAN_MINUTES * 60_000;

export async function getPlan(db: D1Database, userId: string, id: string): Promise<PlanView | null> {
  const p = await db.prepare('SELECT * FROM meal_plan WHERE id = ? AND user_id = ?').bind(id, userId).first<PlanRow>();
  if (!p) return null;
  const [recipes, meals, coach] = await Promise.all([
    db.prepare('SELECT * FROM meal_plan_recipe WHERE plan_id = ?').bind(id).all<{
      id: string;
      name: string;
      description: string | null;
      servings: number;
      steps_json: string;
      ingredients_json: string;
      saved_recipe_id: string | null;
    }>(),
    // A logged meal that was since deleted counts as not logged, so it can be logged again.
    db
      .prepare(
        `SELECT m.*, CASE WHEN i.status IS NOT NULL AND i.status != 'entered-in-error' THEN 1 ELSE 0 END AS still_logged
         FROM meal_plan_meal m LEFT JOIN nutrition_intake i ON i.id = m.logged_intake_id
         WHERE m.plan_id = ? ORDER BY m.log_date, m.position`,
      )
      .bind(id)
      .all<{
        id: string;
        log_date: string;
        meal_type: MealType;
        title: string;
        why: string | null;
        is_new: number;
        components_json: string;
        nutrients_json: string;
        logged_intake_id: string | null;
        logged_at: string | null;
        still_logged: number;
      }>(),
    p.coach_report_date
      ? db
          .prepare(`SELECT report_json FROM coach_report WHERE user_id = ? AND log_date = ? AND status = 'ready'`)
          .bind(userId, p.coach_report_date)
          .first<{ report_json: string }>()
      : null,
  ]);
  const days = new Map<string, PlanView['days'][number]>();
  for (let i = 0; i < p.days; i++) days.set(addDays(p.start_date, i), { date: addDays(p.start_date, i), totals: {}, meals: [] });
  for (const m of meals.results) {
    const nutrients = JSON.parse(m.nutrients_json) as Macros;
    const day = days.get(m.log_date);
    if (!day) continue;
    sum(day.totals, nutrients);
    day.meals.push({
      id: m.id,
      log_date: m.log_date,
      meal_type: m.meal_type,
      title: m.title,
      why: m.why,
      is_new: !!m.is_new,
      components: JSON.parse(m.components_json),
      nutrients,
      logged: m.still_logged && m.logged_intake_id ? { intake_id: m.logged_intake_id, at: m.logged_at ?? '' } : null,
    });
  }
  const failed = stale(p);
  return {
    id: p.id,
    start_date: p.start_date,
    end_date: addDays(p.start_date, p.days - 1),
    status: failed ? 'failed' : p.status,
    created_at: p.created_at,
    error: failed ? 'drafting the plan took too long' : p.error,
    options: p.options_json ? JSON.parse(p.options_json) : null,
    focus: p.focus,
    coach: coach && p.coach_report_date ? { report_date: p.coach_report_date, headline: (JSON.parse(coach.report_json) as CoachReport).headline } : null,
    targets: p.targets_json ? JSON.parse(p.targets_json) : {},
    recipes: recipes.results.map((r) => {
      const ingredients = JSON.parse(r.ingredients_json) as PlanIngredient[];
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        servings: r.servings,
        steps: JSON.parse(r.steps_json),
        ingredients,
        per_serving: {}, // filled below from the foods
        saved_recipe_id: r.saved_recipe_id,
      };
    }),
    days: [...days.values()].map((d) => ({ ...d, totals: rounded(d.totals) })),
  };
}

/** Per-serving numbers of the plan's recipes, from their matched foods. */
export async function withRecipeNumbers(db: D1Database, userId: string, plan: PlanView): Promise<PlanView> {
  const foods = new Map<string, FoodRecord | null>();
  for (const r of plan.recipes) {
    const totals: Macros = {};
    for (const i of r.ingredients) {
      if (!i.food_id || !i.grams) continue;
      if (!foods.has(i.food_id)) foods.set(i.food_id, await getFood(db, userId, i.food_id));
      const f = foods.get(i.food_id);
      if (f) sum(totals, foodMacros(f, i.grams));
    }
    r.per_serving = rounded(Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v / r.servings])));
  }
  return plan;
}

export async function listPlans(db: D1Database, userId: string, limit = 10) {
  const { results } = await db
    .prepare('SELECT id, start_date, days, status, created_at FROM meal_plan WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
    .bind(userId, limit)
    .all<{ id: string; start_date: string; days: number; status: PlanView['status']; created_at: string }>();
  return results.map((r) => ({
    id: r.id,
    start_date: r.start_date,
    end_date: addDays(r.start_date, r.days - 1),
    status: stale(r) ? 'failed' : r.status,
    created_at: r.created_at,
  }));
}

// ---------- acting on a planned meal ----------

/** What logging a planned meal adds: familiar items as they are; a new recipe as its saved recipe, or its ingredients for one portion. */
export async function mealItems(db: D1Database, planId: string, components: Component[]): Promise<ItemRef[]> {
  const items: ItemRef[] = [];
  for (const c of components) {
    if (c.kind === 'familiar') {
      items.push(...c.items);
      continue;
    }
    const r = await db
      .prepare(
        `SELECT pr.name, pr.servings, pr.ingredients_json, pr.saved_recipe_id, rec.food_id AS live_recipe
         FROM meal_plan_recipe pr LEFT JOIN recipe rec ON rec.food_id = pr.saved_recipe_id AND rec.archived = 0
         WHERE pr.id = ? AND pr.plan_id = ?`,
      )
      .bind(c.recipe_id, planId)
      .first<{ name: string; servings: number; ingredients_json: string; saved_recipe_id: string | null; live_recipe: string | null }>();
    if (!r) continue;
    // Saved as a recipe: log a portion of it, so it shows up as that recipe everywhere.
    if (r.live_recipe) items.push({ food_id: r.live_recipe, amount: c.servings, unit: 'serving', display_name: r.name });
    else items.push(...scaled(ingredientRefs(JSON.parse(r.ingredients_json) as PlanIngredient[]), c.servings / r.servings));
  }
  return items;
}

/**
 * Claim a planned meal for logging, so a double tap logs it once. A meal logged earlier whose log entry
 * was deleted can be logged again; a claim older than two minutes was abandoned.
 */
export async function claimMeal(db: D1Database, userId: string, planId: string, mealId: string) {
  const row = await db
    .prepare(
      `UPDATE meal_plan_meal SET logged_intake_id = 'claim', logged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND plan_id = ? AND user_id = ? AND (
         logged_intake_id IS NULL
         OR (logged_intake_id = 'claim' AND logged_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 minutes'))
         OR (logged_intake_id != 'claim' AND NOT EXISTS (SELECT 1 FROM nutrition_intake i WHERE i.id = meal_plan_meal.logged_intake_id AND i.status != 'entered-in-error')))
       RETURNING meal_type, components_json`,
    )
    .bind(mealId, planId, userId)
    .first<{ meal_type: MealType; components_json: string }>();
  if (row) return { meal_type: row.meal_type, components: JSON.parse(row.components_json) as Component[] };
  const exists = await db.prepare('SELECT 1 FROM meal_plan_meal WHERE id = ? AND plan_id = ? AND user_id = ?').bind(mealId, planId, userId).first();
  throw exists ? new HttpError(409, 'this meal is already logged') : new HttpError(404, 'planned meal not found');
}

export const finishClaim = (db: D1Database, mealId: string, intakeId: string | null) =>
  db
    .prepare(`UPDATE meal_plan_meal SET logged_intake_id = ?, logged_at = CASE WHEN ? IS NULL THEN NULL ELSE logged_at END WHERE id = ? AND logged_intake_id = 'claim'`)
    .bind(intakeId, intakeId, mealId)
    .run();

export async function planRecipeInput(db: D1Database, userId: string, planId: string, recipeId: string) {
  const r = await db
    .prepare(
      `SELECT pr.name, pr.servings, pr.ingredients_json, rec.food_id AS saved
       FROM meal_plan_recipe pr LEFT JOIN recipe rec ON rec.food_id = pr.saved_recipe_id AND rec.archived = 0
       WHERE pr.id = ? AND pr.plan_id = ? AND pr.user_id = ?`,
    )
    .bind(recipeId, planId, userId)
    .first<{ name: string; servings: number; ingredients_json: string; saved: string | null }>();
  if (!r) throw new HttpError(404, 'planned recipe not found');
  const ingredients = ingredientRefs(JSON.parse(r.ingredients_json) as PlanIngredient[]);
  return { name: r.name, servings: r.servings, ingredients, saved: r.saved };
}

export const markRecipeSaved = (db: D1Database, recipeId: string, savedId: string) =>
  db.prepare('UPDATE meal_plan_recipe SET saved_recipe_id = ? WHERE id = ?').bind(savedId, recipeId).run();

/** Parse POST /api/meal-plans options. */
export function parseOptions(body: Record<string, unknown>): PlanOptions & { start_date?: string } {
  const variety = body.variety ?? 'balanced';
  if (variety !== 'familiar' && variety !== 'balanced' && variety !== 'adventurous') throw new HttpError(400, 'variety must be familiar, balanced or adventurous');
  if (body.request != null && typeof body.request !== 'string') throw new HttpError(400, 'request must be text');
  const request = typeof body.request === 'string' && body.request.trim() ? body.request.trim().slice(0, 500) : null;
  if (body.start_date != null && (typeof body.start_date !== 'string' || !isDate(body.start_date))) throw new HttpError(400, 'start_date must be YYYY-MM-DD');
  return { variety, request, ...(body.start_date ? { start_date: body.start_date as string } : {}) };
}
