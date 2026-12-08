/**
 * Meal plan routes: draft a week of meals with the AI nutritionist, read plans, and act on a planned
 * meal in one tap (log it, or save its new recipe).
 *
 * GET /api/meal-plans, GET /api/meal-plans/:id, POST /api/meal-plans (drafts in the background; poll
 * until status isn't pending), POST /api/meal-plans/:id/meals/:mealId/log, POST /api/meal-plans/:id/recipes/:recipeId/save.
 * Used by web/src/components/MealPlan.tsx (on the Coach screen) and the MCP tools. The work is in lib/mealplan.ts;
 * logging reuses createManual (routes/intake.ts) and saving reuses saveRecipe (lib/recipes.ts). The log route
 * answers with the new meal so app.ts records it in the meal change log like any other.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { addDays } from '../lib/dates';
import { HttpError } from '../lib/ids';
import { getIntake } from '../lib/intake';
import { claimMeal, createPlan, enqueuePlan, finishClaim, getPlan, listPlans, markRecipeSaved, mealItems, parseOptions, planRecipeInput, withRecipeNumbers } from '../lib/mealplan';
import { getRecipe, saveRecipe } from '../lib/recipes';
import { today } from './day';
import { createManual } from './intake';

export const mealPlans = new Hono<AppEnv>();

async function view(db: D1Database, userId: string, id: string) {
  const p = await getPlan(db, userId, id);
  if (!p) throw new HttpError(404, 'meal plan not found');
  return withRecipeNumbers(db, userId, p);
}

/** GET /api/meal-plans -> today's log date, the latest plan (in full) and the list of recent ones. */
mealPlans.get('/', async (c) => {
  const user = c.get('user');
  const plans = await listPlans(c.env.DB, user.id);
  return c.json({ today: await today(c.env.DB, user.id, user.timezone), latest: plans[0] ? await view(c.env.DB, user.id, plans[0].id) : null, plans });
});

mealPlans.get('/:id', async (c) => c.json(await view(c.env.DB, c.get('user').id, c.req.param('id'))));

/**
 * POST /api/meal-plans -> start drafting a plan for the 7 days from start_date (default today).
 * Body: { start_date?, variety?: 'familiar' | 'balanced' | 'adventurous', request?: "no fish, …" }.
 * Answers 202 with the pending plan (or the finished one when it ran inline); 409 if one is already being drafted.
 */
mealPlans.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const { start_date, ...opts } = parseOptions(body);
  const now = await today(c.env.DB, user.id, user.timezone);
  const start = start_date ?? now;
  if (start < now || start > addDays(now, 7)) throw new HttpError(400, 'a plan can start today or within the next week');
  const id = await createPlan(c.env.DB, user.id, start, opts);
  let waitUntil: ((p: Promise<unknown>) => void) | undefined;
  try {
    const ctx = c.executionCtx;
    waitUntil = (p) => ctx.waitUntil(p);
  } catch {
    waitUntil = undefined; // no execution context (tests): draft before answering
  }
  await enqueuePlan(c.env, { kind: 'meal_plan', planId: id, userId: user.id }, waitUntil);
  return c.json(await view(c.env.DB, user.id, id), 202);
});

/**
 * POST /api/meal-plans/:id/meals/:mealId/log -> log the planned meal now (or at occurrence_at), as its meal type.
 * Answers 201 with the new meal; 409 if it's already logged (deleting that log entry frees it again).
 */
mealPlans.post('/:id/meals/:mealId/log', async (c) => {
  const user = c.get('user');
  const { id, mealId } = c.req.param();
  const body = await c.req.json<{ occurrence_at?: string }>().catch(() => ({}) as { occurrence_at?: string });
  const meal = await claimMeal(c.env.DB, user.id, id, mealId);
  try {
    const items = await mealItems(c.env.DB, id, meal.components);
    if (!items.length) throw new HttpError(409, 'nothing left to log in this planned meal');
    const intakeId = await createManual(c, { meal_type: meal.meal_type, occurrence_at: body.occurrence_at, items, merge: false });
    await finishClaim(c.env.DB, mealId, intakeId);
    return c.json(await getIntake(c.env.DB, user.id, intakeId), 201);
  } catch (e) {
    await finishClaim(c.env.DB, mealId, null);
    throw e;
  }
});

/**
 * POST /api/meal-plans/:id/recipes/:recipeId/save -> save one of the plan's new recipes to the user's recipes.
 * Body: { name? } to save it under another name. Saving twice returns the saved recipe. From then on, logging
 * a planned meal that uses it logs a portion of the saved recipe.
 */
mealPlans.post('/:id/recipes/:recipeId/save', async (c) => {
  const user = c.get('user');
  const { id, recipeId } = c.req.param();
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const input = await planRecipeInput(c.env.DB, user.id, id, recipeId);
  if (input.saved) return c.json(await getRecipe(c.env.DB, user.id, input.saved), 200);
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : input.name;
  const recipe = await saveRecipe(c.env, user, { name, servings: input.servings, ingredients: input.ingredients });
  await markRecipeSaved(c.env.DB, recipeId, recipe.id);
  return c.json(recipe, 201);
});
