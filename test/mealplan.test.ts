import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/worker/env';
import { coachDigest } from '../src/worker/lib/coach';
import { createPlan, PlanOutputError, processPlan, validatePlan, type PlanBrief } from '../src/worker/lib/mealplan';
import { api, json, mockFetch } from './helpers';

const DB = () => (env as unknown as Env).DB;
const daysAgo = (n: number, hour = 8) => {
  const d = new Date(Date.now() - n * 86400000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};

/** Workers AI fake: records the brief it was given and plans from it (ids picked by kind). */
function fakePlanner(seen: PlanBrief[], plan?: (b: PlanBrief) => unknown) {
  return {
    run: async (_m: string, input: { messages: { role: string; content: string }[] }) => {
      const brief = JSON.parse(input.messages[1]!.content) as PlanBrief;
      seen.push(brief);
      return { response: plan ? plan(brief) : defaultPlan(brief) };
    },
  } as unknown as Ai;
}

function defaultPlan(b: PlanBrief) {
  const id = (kind: string) => b.familiar.find((f) => f.kind === kind)!.id;
  return {
    focus: 'Protein at breakfast, as the coach suggested.',
    new_recipes: [
      {
        key: 'n1',
        name: 'Chicken rice bowl',
        description: 'Chicken, rice and broccoli.',
        servings: 2,
        steps: ['Cook the rice.', 'Grill the chicken.'],
        ingredients: [
          { name: 'chicken breast, raw', amount: 300, unit: 'g', kcal_per_100g: 120 },
          { name: 'brown rice, cooked', amount: 300, unit: 'g' },
          // No food database has it: listed, but never counted with the model's guess.
          { name: 'dragonfruit glaze', amount: 2, unit: 'tbsp', kcal_per_100g: 300 },
        ],
      },
      { key: 'n2', name: 'Never used', servings: 1, steps: [], ingredients: [{ name: 'tofu', amount: 100, unit: 'g' }] },
    ],
    days: b.dates.map((d, i) => ({
      date: d.date,
      meals: [
        { meal_type: 'breakfast', use: [{ id: id('meal'), servings: 1 }], why: 'Your usual, 20 g protein.' },
        { meal_type: 'dinner', use: [{ id: i < 2 ? 'n1' : id('recipe'), servings: 1 }, { id: 'zz-unknown' }], why: 'Leftovers tomorrow.' },
        ...(i === 0 ? [{ meal_type: 'snack', use: [{ id: id('favorite'), servings: 2 }] }] : []),
      ],
    })),
  };
}

async function setup(email: string) {
  const E = { DEV_USER_EMAIL: email };
  const food = async (name: string, grams: number, kcal: number, protein: number) =>
    (await api('/foods', { method: 'POST', json: { name, serving_grams: grams, per_serving: { ENERC_KCAL: kcal, PROCNT: protein } } }, E)).data;
  const oats = await food('Overnight oats', 250, 400, 20);
  const chicken = await food('chicken breast, raw', 100, 120, 22.5);
  const rice = await food('brown rice, cooked', 100, 112, 2.6);
  const almonds = await food('Almonds', 28, 164, 6);
  for (const n of [3, 5])
    expect(
      (
        await api(
          '/intake',
          { method: 'POST', json: { meal_type: 'breakfast', occurrence_at: daysAgo(n), merge: false, items: [{ food_id: oats.id, amount: 1, unit: 'serving' }] } },
          E,
        )
      ).status,
    ).toBe(201);
  const recipe = (await api('/recipes', { method: 'POST', json: { name: 'Turkey chili', servings: 4, ingredients: [{ food_id: chicken.id, amount: 800, unit: 'g' }] } }, E)).data;
  await api('/foods/favorites', { method: 'POST', json: { name: 'Usual nuts', food_id: almonds.id, amount: 1, unit: 'oz' } }, E);
  await api('/goals', { method: 'PUT', json: { energy: 2000, protein: 140 } }, E);
  const user = await DB().prepare('SELECT id, access_sub, email, timezone FROM users WHERE email = ?').bind(email).first<any>();
  await DB().prepare(`UPDATE goal SET start_date = '2026-01-01' WHERE user_id = ?`).bind(user.id).run();
  // The coach's latest advice, which the plan is built on.
  const report = {
    headline: 'Breakfast protein is the gap',
    summary: 's',
    periods: { day: [], week: [], month: [] },
    wins: [],
    watch: [],
    coaching: [{ title: 'Add protein at breakfast', detail: 'Your breakfasts average 20 g.' }],
    logging: { summary: '', tips: [] },
  };
  await DB()
    .prepare(`INSERT INTO coach_report (id, user_id, log_date, partial, status, report_json) VALUES (?, ?, date('now', '-1 day'), 0, 'ready', ?)`)
    .bind(crypto.randomUUID(), user.id, JSON.stringify(report))
    .run();
  return { E, user, oats, chicken, rice, almonds, recipe };
}

describe('meal plan', () => {
  afterEach(() => vi.restoreAllMocks());
  // Food database searches find nothing, so only the user's own foods match.
  const noDatabase = () => mockFetch((url) => (url.hostname === 'api.nal.usda.gov' ? json({ foods: [] }) : undefined));

  it('drafts a week from the coach report and familiar meals, with numbers from the food database', async () => {
    const { E, chicken, rice } = await setup('plan-draft@example.test');
    noDatabase();
    const seen: PlanBrief[] = [];
    const r = await api('/meal-plans', { method: 'POST', json: { variety: 'familiar', request: 'no fish' } }, { ...E, AI: fakePlanner(seen) });
    expect(r.status).toBe(202);
    const plan = r.data;
    expect(plan.status).toBe('ready');

    const brief = seen[0]!;
    expect(brief.coach).toMatchObject({ headline: 'Breakfast protein is the gap', coaching: [{ title: 'Add protein at breakfast' }] });
    expect(brief.targets).toMatchObject({ ENERC_KCAL: 2000, PROCNT: 140 });
    expect(brief.variety).toEqual({ level: 'familiar', new_recipes: [1, 2] });
    expect(brief.request).toBe('no fish');
    expect(brief.dates).toHaveLength(7);
    const kinds = Object.fromEntries(brief.familiar.map((f) => [f.kind, f]));
    expect(kinds.meal).toMatchObject({ name: 'Overnight oats', eaten_as: ['breakfast'], times_60d: 2, kcal: 400, protein: 20 });
    expect(kinds.recipe).toMatchObject({ name: 'Turkey chili', kcal: 240, protein: 45 });
    expect(kinds.favorite).toMatchObject({ name: 'Usual nuts', times_60d: 0 });

    expect(plan.focus).toMatch(/Protein at breakfast/);
    expect(plan.coach.headline).toBe('Breakfast protein is the gap');
    // The unused recipe is dropped; the used one's ingredients are matched to the user's foods.
    expect(plan.recipes).toHaveLength(1);
    const bowl = plan.recipes[0];
    expect(bowl.ingredients.map((i: any) => [i.display_name, i.food_id, i.grams])).toEqual([
      ['chicken breast, raw', chicken.id, 300],
      ['brown rice, cooked', rice.id, 300],
      ['dragonfruit glaze', null, null],
    ]);
    expect(bowl.per_serving).toMatchObject({ ENERC_KCAL: 348, PROCNT: 37.7 });

    expect(plan.days).toHaveLength(7);
    const d0 = plan.days[0];
    expect(d0.meals.map((m: any) => [m.meal_type, m.title, m.is_new])).toEqual([
      ['breakfast', 'Overnight oats', false],
      ['dinner', 'Chicken rice bowl', true],
      ['snack', 'Usual nuts', false],
    ]);
    // 400 oats + 348 bowl + 2 oz almonds (2 × 28.3 g, the favorite's saved weight, at 164 kcal / 28 g).
    expect(d0.totals.ENERC_KCAL).toBeCloseTo(400 + 348 + 331.6, 0);
    expect(plan.days[3].meals[1]).toMatchObject({ title: 'Turkey chili', nutrients: { ENERC_KCAL: 240 } });
  });

  it('logs a planned meal once, from the plan or its saved recipe, and the coach sees it', async () => {
    const { E, user, chicken, rice } = await setup('plan-log@example.test');
    noDatabase();
    const plan = (await api('/meal-plans', { method: 'POST', json: {} }, { ...E, AI: fakePlanner([]) })).data;
    const dinner = plan.days[0].meals.find((m: any) => m.meal_type === 'dinner');
    const log = (mealId: string) => api(`/meal-plans/${plan.id}/meals/${mealId}/log`, { method: 'POST', json: {} }, E);

    const first = await log(dinner.id);
    expect(first.status).toBe(201);
    expect(first.data).toMatchObject({ meal_type: 'dinner', status: 'completed', source: 'manual' });
    expect(first.data.items.map((i: any) => [i.food_id, i.grams])).toEqual([
      [chicken.id, 150],
      [rice.id, 150],
    ]);
    expect(Math.round(first.data.totals.ENERC_KCAL)).toBe(348);
    // Recorded in the meal change log like any new meal.
    const ev = await DB().prepare(`SELECT kind FROM meal_event WHERE intake_id = ? ORDER BY at`).bind(first.data.id).all<{ kind: string }>();
    expect(ev.results.map((e) => e.kind)).toContain('meal_created');

    expect((await log(dinner.id)).status).toBe(409);
    let read = (await api(`/meal-plans/${plan.id}`, {}, E)).data;
    expect(read.days[0].meals.find((m: any) => m.id === dinner.id).logged.intake_id).toBe(first.data.id);

    // Deleting the logged meal frees the planned one.
    expect((await api(`/intake/${first.data.id}`, { method: 'DELETE' }, E)).status).toBe(204);
    read = (await api(`/meal-plans/${plan.id}`, {}, E)).data;
    expect(read.days[0].meals.find((m: any) => m.id === dinner.id).logged).toBeNull();

    // Save the new recipe; the leftovers on day 2 then log as a serving of it.
    const saved = await api(`/meal-plans/${plan.id}/recipes/${plan.recipes[0].id}/save`, { method: 'POST', json: {} }, E);
    expect(saved.status).toBe(201);
    expect(saved.data).toMatchObject({ name: 'Chicken rice bowl', servings: 2 });
    expect(saved.data.per_serving.ENERC_KCAL).toBe(348);
    const again = await api(`/meal-plans/${plan.id}/recipes/${plan.recipes[0].id}/save`, { method: 'POST', json: {} }, E);
    expect(again.status).toBe(200);
    expect(again.data.id).toBe(saved.data.id);

    const leftovers = plan.days[1].meals.find((m: any) => m.meal_type === 'dinner');
    const second = await log(leftovers.id);
    expect(second.data.items).toHaveLength(1);
    expect(second.data.items[0]).toMatchObject({ food_id: saved.data.id, amount_value: 1, amount_unit: 'serving' });
    expect(Math.round(second.data.totals.ENERC_KCAL)).toBe(348);

    // Breakfast logs the familiar meal's items as they were logged before.
    const breakfast = await log(plan.days[0].meals[0].id);
    expect(breakfast.data.items[0]).toMatchObject({ grams: 250 });

    const today = plan.start_date;
    const digest = await coachDigest(DB(), user, today, true);
    expect(digest.meal_plan).toMatchObject({ from: today });
    expect(digest.meal_plan!.coming_up[0]).toMatchObject({ meal_type: 'breakfast', title: 'Overnight oats' });
    // The plan is optional: the coach never gets counts of what was or wasn't followed.
    expect(JSON.stringify(digest.meal_plan)).not.toMatch(/logged|planned_so_far/);
  });

  it('leaves coaching about following the last plan out of the brief, and counts how often favorites are eaten', async () => {
    const { E, user, almonds } = await setup('plan-nag@example.test');
    noDatabase();
    await api('/intake', { method: 'POST', json: { meal_type: 'snack', occurrence_at: daysAgo(2, 15), merge: false, items: [{ food_id: almonds.id, amount: 1, unit: 'oz' }] } }, E);
    const report = {
      headline: 'Only 1 day logged and 0 of 12 plan meals eaten',
      summary: 'The plan is sitting unused.',
      periods: { day: [], week: [], month: [] },
      wins: [],
      watch: ['Fiber low 10 days running'],
      coaching: [
        { title: 'Make a real decision about the plan', detail: "It's 0 of 16 planned meals. Eat from it or let's scrap it." },
        { title: 'Add beans at lunch', detail: 'Fiber has been under 15 g for 10 days.' },
      ],
      logging: { summary: '', tips: [] },
    };
    await DB().prepare(`UPDATE coach_report SET report_json = ? WHERE user_id = ?`).bind(JSON.stringify(report), user.id).run();
    const seen: PlanBrief[] = [];
    expect((await api('/meal-plans', { method: 'POST', json: { variety: 'familiar' } }, { ...E, AI: fakePlanner(seen) })).status).toBe(202);
    expect(seen[0]!.coach).toMatchObject({ headline: '', summary: '', watch: ['Fiber low 10 days running'], coaching: [{ title: 'Add beans at lunch' }] });
    expect(seen[0]!.coach!.coaching).toHaveLength(1);
    expect(seen[0]!.familiar.find((f) => f.kind === 'favorite')).toMatchObject({ name: 'Usual nuts', times_60d: 1 });
  });

  it('stores a plan once when its job is delivered twice at the same time', async () => {
    const { user } = await setup('plan-twice@example.test');
    noDatabase();
    const planId = await createPlan(DB(), user.id, new Date().toISOString().slice(0, 10), { variety: 'balanced', request: null });
    const E = { ...(env as unknown as Env), AI: fakePlanner([]), JOBS: undefined, HISTORY: undefined };
    const msg = { kind: 'meal_plan' as const, planId, userId: user.id };
    await Promise.all([processPlan(E, msg, true), processPlan(E, msg, true)]);
    const p = await DB().prepare('SELECT status FROM meal_plan WHERE id = ?').bind(planId).first<{ status: string }>();
    expect(p!.status).toBe('ready');
    const n = await DB().prepare('SELECT COUNT(*) AS n FROM meal_plan_meal WHERE plan_id = ?').bind(planId).first<{ n: number }>();
    const r = await DB().prepare('SELECT COUNT(*) AS n FROM meal_plan_recipe WHERE plan_id = ?').bind(planId).first<{ n: number }>();
    expect(n!.n).toBe(15); // 7 breakfasts, 7 dinners, 1 snack
    expect(r!.n).toBe(1);
  });

  it('drafts one plan at a time and records a failure', async () => {
    const { E, user } = await setup('plan-once@example.test');
    await DB().prepare(`INSERT INTO meal_plan (id, user_id, start_date, days, status) VALUES (?, ?, date('now'), 7, 'pending')`).bind(crypto.randomUUID(), user.id).run();
    expect((await api('/meal-plans', { method: 'POST', json: {} }, { ...E, AI: fakePlanner([]) })).status).toBe(409);
    await DB().prepare(`DELETE FROM meal_plan WHERE user_id = ?`).bind(user.id).run();

    const bad = await api('/meal-plans', { method: 'POST', json: {} }, { ...E, AI: fakePlanner([], () => ({ days: [] })) });
    expect(bad.data).toMatchObject({ status: 'failed' });
    expect((await api('/meal-plans', {}, E)).data.latest.status).toBe('failed');

    expect((await api('/meal-plans', { method: 'POST', json: { variety: 'wild' } }, E)).status).toBe(400);
    expect((await api('/meal-plans', { method: 'POST', json: { start_date: '2001-01-01' } }, E)).status).toBe(400);
  });
});

describe('validatePlan', () => {
  const brief = {
    dates: [
      { date: '2026-12-08', weekday: 'Tuesday' },
      { date: '2026-12-09', weekday: 'Wednesday' },
    ],
    familiar: [{ id: 'm1' }, { id: 'r1' }],
  } as unknown as PlanBrief;

  it('keeps known ids and planned dates, clamps servings, and drops what nothing uses', () => {
    const p = validatePlan(
      {
        focus: 'f',
        new_recipes: [
          {
            key: 'n1',
            name: 'Soup',
            servings: 40,
            steps: ['a'],
            ingredients: [
              { name: 'lentils', amount: '200', unit: 'g' },
              { name: 'bad', amount: -1, unit: 'g' },
            ],
          },
          { key: 'm1', name: 'Clash', ingredients: [{ name: 'x', amount: 1, unit: 'g' }] },
          { key: 'n3', name: 'Unused', ingredients: [{ name: 'x', amount: 1, unit: 'g' }] },
        ],
        days: [
          {
            date: '2026-12-08',
            meals: [
              { meal_type: 'lunch', use: [{ id: 'n1', servings: 9 }, 'r1', { id: 'nope' }] },
              { meal_type: 'brunch', use: ['m1'] },
            ],
          },
          {
            date: '2026-12-09',
            meals: [
              { meal_type: 'dinner', use: [{ id: 'nope' }] },
              { meal_type: 'breakfast', use: [{ id: 'm1', servings: 0 }] },
            ],
          },
          { date: '2027-01-01', meals: [{ meal_type: 'lunch', use: ['m1'] }] },
        ],
      },
      brief,
    );
    expect(p.new_recipes.map((r) => [r.key, r.servings, r.ingredients])).toEqual([['n1', 12, [{ name: 'lentils', amount: 200, unit: 'g' }]]]);
    expect(p.days).toEqual([
      {
        date: '2026-12-08',
        meals: [
          {
            meal_type: 'lunch',
            why: '',
            use: [
              { id: 'n1', servings: 4 },
              { id: 'r1', servings: 1 },
            ],
          },
        ],
      },
      { date: '2026-12-09', meals: [{ meal_type: 'breakfast', why: '', use: [{ id: 'm1', servings: 1 }] }] },
    ]);
  });

  it('refuses a plan that covers too few days', () => {
    expect(() => validatePlan({ days: [] }, brief)).toThrow(PlanOutputError);
    expect(() => validatePlan('not json at all', brief)).toThrow();
  });
});
