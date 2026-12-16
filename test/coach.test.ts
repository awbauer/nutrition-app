import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/worker/env';
import {
  coachDigest,
  followUpText,
  generateReport,
  loggingScore,
  naggingText,
  recommendationOutcomes,
  runDueReports,
  sameFood,
  validateReport,
  withoutPlanNag,
  type PeriodStats,
} from '../src/worker/lib/coach';
import { api } from './helpers';

const REPORT = {
  headline: 'Protein is on track; calories ran high this week',
  summary: 'You logged most days.',
  periods: { day: ['a'], week: ['b'], month: ['c'] },
  wins: ['w'],
  watch: [],
  coaching: [{ title: 'Add fruit at breakfast', detail: 'Fiber is low.' }],
  logging: { summary: 'Good.', tips: [] },
};

/** Workers AI fake: records the digest it was given and answers with REPORT. */
function fakeAi(seen: unknown[] = []) {
  return {
    run: async (_m: string, input: { messages: { role: string; content: string }[] }) => {
      seen.push(JSON.parse(input.messages[1]!.content));
      return { response: REPORT };
    },
  } as unknown as Ai;
}

async function setup(email: string) {
  const E = { DEV_USER_EMAIL: email };
  const food = await api('/foods', { method: 'POST', json: { name: 'Chicken & rice', serving_grams: 100, per_serving: { ENERC_KCAL: 600, PROCNT: 45 } } }, E);
  const log = (meal_type: string, at: string, display_name = 'chicken & rice') =>
    api('/intake', { method: 'POST', json: { meal_type, occurrence_at: at, merge: false, items: [{ food_id: food.data.id, amount: 1, unit: 'serving', display_name }] } }, E);
  await api('/goals', { method: 'PUT', json: { energy: 2000, protein: 120 } }, E);
  await (env as unknown as Env).DB.prepare(`UPDATE goal SET start_date = '2026-10-01' WHERE user_id = (SELECT id FROM users WHERE email = ?)`).bind(email).run();
  const me = await (env as unknown as Env).DB.prepare('SELECT id, access_sub, email, timezone FROM users WHERE email = ?').bind(email).first<any>();
  return { E, log, user: me };
}

describe('coach digest', () => {
  it('counts the day, week and month from the log, including how well it was logged', async () => {
    const { log, user } = await setup('coach-digest@example.test');
    // Times are UTC; the user's zone is UTC with a 04:00 cutoff.
    await log('lunch', '2026-11-10T12:00:00Z');
    await log('dinner', '2026-11-10T19:00:00Z');
    await log('lunch', '2026-11-12T12:00:00Z');
    await log('lunch', '2026-10-25T12:00:00Z'); // 18 days back: in the month, not the week
    const d = await coachDigest((env as unknown as Env).DB, user, '2026-11-12');
    expect(d.targets).toMatchObject({ ENERC_KCAL: 2000, PROCNT: 120 });
    expect(d.day).toMatchObject({ days_logged: 1, avg: expect.objectContaining({ ENERC_KCAL: 600, PROCNT: 45 }) });
    expect(d.day.meals).toEqual([{ meal_type: 'lunch', time: '12:00', items: [{ name: 'chicken & rice', kcal: 600, protein: 45, estimated: false }] }]);
    expect(d.week).toMatchObject({ days: 7, days_logged: 2, days_probably_incomplete: 1, meals_per_logged_day: 1.5 });
    expect(d.week.avg.ENERC_KCAL).toBe(900);
    expect(d.week.meal_days).toEqual({ breakfast: 0, lunch: 2, dinner: 1 });
    expect(d.month.days_logged).toBe(3);
    expect(d.top_foods_month[0]).toMatchObject({ name: 'chicken & rice', times: 4, kcal_share_pct: 100 });
    expect(d.new_foods_week).toEqual([]);
    expect(d.logging_score).toBeGreaterThan(0);
  });

  it('scores logging from coverage, matching, answers and promptness', () => {
    const base: PeriodStats = {
      from: '',
      to: '',
      days: 7,
      days_logged: 7,
      days_probably_incomplete: 0,
      avg: {},
      days_within_10pct_kcal: 0,
      days_protein_target_met: 0,
      meals_per_logged_day: 3,
      meal_days: { breakfast: 7, lunch: 7, dinner: 7 },
      items: 20,
      pct_items_ai_estimate: 0,
      pct_items_unsure: 0,
      meals_waiting_on_answers: 0,
      median_log_delay_min: 0,
      sources: {},
    };
    expect(loggingScore(base)).toBe(100);
    expect(loggingScore({ ...base, days_logged: 0 })).toBe(0);
    expect(loggingScore({ ...base, days_logged: 3, meal_days: { breakfast: 0, lunch: 3, dinner: 3 }, pct_items_ai_estimate: 50, median_log_delay_min: 300 })).toBeLessThan(60);
  });

  it('keeps only well-formed report fields', () => {
    expect(validateReport(JSON.stringify({ ...REPORT, coaching: [{ title: 'x' }, { title: 'y', detail: 'z' }], extra: 1 }))).toMatchObject({
      coaching: [{ title: 'y', detail: 'z' }],
    });
    expect(() => validateReport({ summary: 'no headline' })).toThrow();
  });
});

describe('coach reports', () => {
  it('writes today so far on demand, and the nightly run replaces it once the day is over', async () => {
    const { E, log, user } = await setup('coach-run@example.test');
    const now = new Date();
    await log('lunch', new Date(now.getTime() - 3600000).toISOString());
    const seen: any[] = [];
    const run = await api('/coach/run', { method: 'POST' }, { ...E, AI: fakeAi(seen) });
    expect(run.data).toMatchObject({ status: 'ready', partial: true, report: { headline: REPORT.headline } });
    expect(seen[0]).toMatchObject({ partial: true, targets: { ENERC_KCAL: 2000 } });
    const list = await api('/coach', {}, E);
    expect(list.data.latest).toMatchObject({ log_date: run.data.log_date, partial: true });

    // Two days later at 05:00 UTC, the nightly run writes the day that just ended…
    const later = new Date(`${run.data.log_date}T05:00:00Z`);
    later.setUTCDate(later.getUTCDate() + 1);
    const runEnv = { ...(env as unknown as Env), HISTORY: undefined, AI: fakeAi(seen) } as Env;
    const first = await runDueReports(runEnv, later);
    expect(first.written).toBeGreaterThanOrEqual(1);
    const mine = await api('/coach', {}, E);
    expect(mine.data.reports.map((r: any) => [r.log_date, r.partial])).toContainEqual([run.data.log_date, false]);
    // …and only once.
    const before = seen.length;
    await runDueReports(runEnv, later);
    expect(seen.filter((d) => d.reviewed_date === run.data.log_date).length).toBe(seen.slice(0, before).filter((d) => d.reviewed_date === run.data.log_date).length);
    expect(user.id).toBeTruthy();
  });

  it('records a failure when the model keeps answering nonsense, and keeps reports private', async () => {
    const { E, log } = await setup('coach-fail@example.test');
    await log('lunch', new Date(Date.now() - 3600000).toISOString());
    const bad = { run: async () => ({ response: 'not json' }) } as unknown as Ai;
    const r = await api('/coach/run', { method: 'POST' }, { ...E, AI: bad });
    expect(r.data).toMatchObject({ status: 'failed' });
    expect((await api(`/coach/${r.data.log_date}`, {}, { DEV_USER_EMAIL: 'coach-other@example.test' })).status).toBe(404);
  });
});

describe('coach v2: macro split, streaks, changes, plans, no repeats', () => {
  it('computes the macro split from grams and judges it against targets or healthy ranges', async () => {
    const { macroSplit, macroReference, streak } = await import('../src/worker/lib/coach');
    expect(macroSplit({ PROCNT: 60, FAT: 120, CHOCDF: 220 })).toEqual({ protein_pct: 11, fat_pct: 49, carbs_pct: 40 });
    expect(macroSplit({ PROCNT: 5 })).toBeNull();
    expect(macroReference({})).toMatchObject({ source: 'healthy ranges', carbs_pct: [45, 65] });
    expect(macroReference({ ENERC_KCAL: 2000, PROCNT: 150 })).toMatchObject({
      source: 'derived from your calorie and protein targets',
      protein_pct: [25, 35],
      fat_pct: [20, 35],
      carbs_pct: [35, 50],
      fat_g: [44, 78],
    });
    // 150 g protein in 1,800 kcal is 33%: carbs are what's left after 20-35% fat, so 196 g is inside, not "under the floor".
    const mine = macroReference({ ENERC_KCAL: 1800, PROCNT: 150 });
    expect(mine).toMatchObject({ carbs_pct: [32, 47], carbs_g: [144, 212] });
    expect(196).toBeGreaterThanOrEqual(mine.carbs_g![0]);
    expect(macroReference({ ENERC_KCAL: 2000, FAT: 60 })).toMatchObject({ source: 'your targets', fat_pct: [22, 32], fat_g: [54, 66] });
    const days: { date: string; meals: number; totals: Record<string, number> }[] = [
      { date: '2026-11-10', meals: 2, totals: { PROCNT: 50 } },
      { date: '2026-11-11', meals: 0, totals: {} },
      { date: '2026-11-12', meals: 3, totals: { PROCNT: 60 } },
      { date: '2026-11-13', meals: 3, totals: { PROCNT: 70 } },
      { date: '2026-11-09', meals: 3, totals: { PROCNT: 140 } },
    ];
    expect(streak(days, '2026-11-13', (t) => (t.PROCNT ?? 0) < 100)).toEqual({ days_running: 3, days_in_last_7_logged: 3 });
  });

  it('gives the coach the split, the streak, the change and real high-protein meals to plan with', async () => {
    const email = 'coach-v2@example.test';
    const E = { DEV_USER_EMAIL: email };
    const mk = async (name: string, kcal: number, p: number, f: number, c: number) =>
      (await api('/foods', { method: 'POST', json: { name, serving_grams: 100, per_serving: { ENERC_KCAL: kcal, PROCNT: p, FAT: f, CHOCDF: c } } }, E)).data.id as string;
    const eggs = await mk('eggs and smoked salmon', 420, 42, 24, 4);
    const toast = await mk('toast with butter', 300, 6, 14, 36);
    const bacon = await mk('bacon cheeseburger', 900, 35, 60, 45);
    await api('/goals', { method: 'PUT', json: { energy: 2000, protein: 150 } }, E);
    await (env as unknown as Env).DB.prepare(`UPDATE goal SET start_date = '2026-10-01' WHERE user_id = (SELECT id FROM users WHERE email = ?)`).bind(email).run();
    const log = (meal_type: string, at: string, food_id: string, display_name: string) =>
      api('/intake', { method: 'POST', json: { meal_type, occurrence_at: at, merge: false, items: [{ food_id, amount: 1, unit: 'serving', display_name }] } }, E);
    // The week before: a high-protein breakfast; this week: toast and burgers.
    await log('breakfast', '2026-11-03T08:00:00Z', eggs, 'eggs and smoked salmon');
    for (const d of ['10', '11', '12', '13']) {
      await log('breakfast', `2026-11-${d}T08:00:00Z`, toast, 'toast with butter');
      await log('dinner', `2026-11-${d}T19:00:00Z`, bacon, 'bacon cheeseburger');
    }
    const user = await (env as unknown as Env).DB.prepare('SELECT id, access_sub, email, timezone FROM users WHERE email = ?').bind(email).first<any>();
    const d = await coachDigest((env as unknown as Env).DB, user, '2026-11-13');
    expect(d.macro_split.day).toMatchObject({ protein_pct: 14, fat_pct: 58, carbs_pct: 28 });
    expect(d.macro_reference.source).toBe('derived from your calorie and protein targets');
    expect(d.streaks.map((s) => s.issue)).not.toContain('carbs low'); // no carbs target: carbs are the remainder
    expect(d.streaks.map((s) => s.issue)).toEqual(expect.arrayContaining(['protein short', 'fat-heavy']));
    expect(d.streaks.find((s) => s.issue === 'protein short')).toMatchObject({ days_running: 5 }); // every logged day, Nov 3 included
    expect(d.plans.protein_per_meal_30d.breakfast).toMatchObject({ meals: 5, median_g: 6, big_meals_left_out: 0 });
    expect(d.plans.high_protein_meals.breakfast?.[0]).toMatchObject({ items: ['eggs and smoked salmon'], protein_g: 42 });
    expect(d.plans.top_fat_sources_week[0]).toMatchObject({ name: 'bacon cheeseburger', fat_g: 240 });
    expect(d.changes.some((c) => c.what === 'days logged')).toBe(true);
  });

  it('uses the median breakfast and leaves out a 1,000+ kcal brunch', async () => {
    const email = 'coach-brunch@example.test';
    const E = { DEV_USER_EMAIL: email };
    const mk = async (name: string, kcal: number, p: number) =>
      (await api('/foods', { method: 'POST', json: { name, serving_grams: 100, per_serving: { ENERC_KCAL: kcal, PROCNT: p, FAT: 10, CHOCDF: 40 } } }, E)).data.id as string;
    const oats = await mk('oats', 350, 18);
    const eggs = await mk('eggs on toast', 400, 22);
    const brunch = await mk('brunch: quiche, sashimi, shake', 1600, 63);
    const log = (at: string, food_id: string, display_name: string) =>
      api('/intake', { method: 'POST', json: { meal_type: 'breakfast', occurrence_at: at, merge: false, items: [{ food_id, amount: 1, unit: 'serving', display_name }] } }, E);
    await log('2026-11-10T08:00:00Z', oats, 'oats');
    await log('2026-11-11T08:00:00Z', eggs, 'eggs on toast');
    await log('2026-11-12T08:00:00Z', oats, 'oats');
    await log('2026-11-13T08:00:00Z', brunch, 'brunch');
    const user = await (env as unknown as Env).DB.prepare('SELECT id, access_sub, email, timezone FROM users WHERE email = ?').bind(email).first<any>();
    const d = await coachDigest((env as unknown as Env).DB, user, '2026-11-13');
    expect(d.plans.protein_per_meal_30d.breakfast).toEqual({ median_g: 18, meals: 3, big_meals_left_out: 1 });
    // Not offered as a breakfast to repeat either.
    expect((d.plans.high_protein_meals.breakfast ?? []).some((m) => m.items.includes('brunch'))).toBe(false);
  });

  it('rewrites a headline that repeats a recent one, and tells the coach what it said before', async () => {
    const { E, log, user } = await setup('coach-repeat@example.test');
    await log('lunch', '2026-11-12T12:00:00Z');
    await log('lunch', '2026-11-13T12:00:00Z');
    const seen: any[] = [];
    const answers = [
      { ...REPORT, headline: 'Protein is short again this week' },
      { ...REPORT, headline: 'Protein is still short this week' },
      { ...REPORT, headline: 'Breakfasts average 21 g: three from your log hit 40 g' },
    ];
    const ai = {
      run: async (_m: string, input: { messages: { role: string; content: string }[] }) => {
        seen.push(input.messages);
        return { response: answers.shift() };
      },
    } as unknown as Ai;
    const runEnv = { ...(env as unknown as Env), HISTORY: undefined, AI: ai } as Env;
    const first = await generateReport(runEnv, user, '2026-11-12', false);
    expect(first.report?.headline).toBe('Protein is short again this week');
    const second = await generateReport(runEnv, user, '2026-11-13', false);
    expect(second.report?.headline).toBe('Breakfasts average 21 g: three from your log hit 40 g');
    // The second day's digest carried the first headline, and the retry said why.
    expect(JSON.parse(seen[1][1].content).previous_reports[0]).toMatchObject({ date: '2026-11-12', headline: 'Protein is short again this week' });
    expect(seen[2].at(-1).content).toMatch(/repeats a recent one/);
    expect(E).toBeTruthy();
  });

  it('rewrites a report that nags about following the meal plan', async () => {
    const { log, user } = await setup('coach-plan-nag@example.test');
    await log('lunch', '2026-11-20T12:00:00Z');
    const seen: any[] = [];
    const nag = { title: 'Make a real decision about the plan', detail: "It's now 0 of 16 planned meals eaten. Either eat from it tomorrow, or let's scrap it." };
    const answers = [
      { ...REPORT, headline: 'Only 1 day logged and 0 of 12 plan meals eaten', coaching: [nag] },
      { ...REPORT, headline: 'Breakfast protein is the gap', coaching: [{ title: 'Add eggs at breakfast', detail: "Tuesday's planned omelet would do it." }] },
    ];
    const ai = {
      run: async (_m: string, input: { messages: { role: string; content: string }[] }) => {
        seen.push(input.messages);
        return { response: answers.shift() };
      },
    } as unknown as Ai;
    const r = await generateReport({ ...(env as unknown as Env), HISTORY: undefined, AI: ai } as Env, user, '2026-11-20', false);
    expect(r.report?.headline).toBe('Breakfast protein is the gap');
    expect(seen).toHaveLength(2);
    expect(seen[1].at(-1).content).toMatch(/meal plan itself the subject.*0 of 12 plan meals/);
  });

  it('tells nagging about the plan from naming a planned meal', () => {
    for (const t of [
      "It's now 0 of 16 planned meals eaten",
      'Only 1 day logged and 0 of 12 plan meals eaten — the plan is sitting unused',
      'Make a real decision about the plan',
      'Either follow the plan or draft a new one',
      'Scrap it and build a new plan around what you eat',
      "You haven't been following your meal plan",
      'Restart the plan tomorrow',
    ])
      expect(naggingText(t), t).toBe(true);
    for (const t of [
      "Tuesday's planned salmon bowl would close the gap",
      'Add eggs at breakfast: 3 eggs hit 19 g',
      'Plan a protein snack for the afternoon',
      'Turn breakfast into a concrete plan: these three from your log hit 40 g',
    ])
      expect(naggingText(t), t).toBe(false);
    const kept = withoutPlanNag({
      ...REPORT,
      coaching: [
        { title: 'Make a real decision about the plan', detail: 'x' },
        { title: 'Add eggs at breakfast', detail: 'y' },
      ],
      watch: ['0 of 16 planned meals eaten', 'Sodium is creeping up'],
    } as any);
    expect(kept.coaching.map((c) => c.title)).toEqual(['Add eggs at breakfast']);
    expect(kept.watch).toEqual(['Sodium is creeping up']);
  });
});

describe('things to try', () => {
  it('offers good meals and foods that have not come back lately, and saved favorites not eaten this month', async () => {
    const email = 'coach-try@example.test';
    const E = { DEV_USER_EMAIL: email };
    const mk = async (name: string, kcal: number, p: number, fiber: number) =>
      (await api('/foods', { method: 'POST', json: { name, serving_grams: 100, per_serving: { ENERC_KCAL: kcal, PROCNT: p, FAT: 10, CHOCDF: 30, FIBTG: fiber } } }, E)).data
        .id as string;
    const chili = await mk('turkey bean chili', 450, 40, 12);
    const lentils = await mk('lentil soup', 300, 18, 10);
    const toast = await mk('toast', 200, 6, 2);
    const oil = await mk('olive oil', 30, 0, 0);
    const bar = await mk('protein bar', 200, 20, 3);
    await api('/goals', { method: 'PUT', json: { energy: 2000, protein: 150 } }, E);
    await (env as unknown as Env).DB.prepare(`UPDATE goal SET start_date = '2026-09-01' WHERE user_id = (SELECT id FROM users WHERE email = ?)`).bind(email).run();
    const log = (meal_type: string, at: string, food_id: string, display_name: string) =>
      api('/intake', { method: 'POST', json: { meal_type, occurrence_at: at, merge: false, items: [{ food_id, amount: 1, unit: 'serving', display_name }] } }, E);
    // A month ago: chili and lentil soup (twice each), a splash of oil on its own (not a meal worth repeating). Lately: toast, and the lentil soup once more.
    for (const d of ['10-20', '10-27']) {
      await log('dinner', `2026-${d}T19:00:00Z`, chili, 'turkey bean chili');
      await log('lunch', `2026-${d}T12:00:00Z`, lentils, 'lentil soup');
      await log('dinner', `2026-${d}T19:05:00Z`, oil, 'olive oil');
    }
    for (const d of ['11-10', '11-11', '11-12']) await log('breakfast', `2026-${d}T08:00:00Z`, toast, 'toast');
    await log('lunch', '2026-11-12T12:00:00Z', lentils, 'lentil soup');
    await api('/foods/favorites', { method: 'POST', json: { name: 'usual bar', food_id: bar, amount: 1, unit: 'serving' } }, E);
    await api('/foods/favorites', { method: 'POST', json: { name: 'toast', food_id: toast, amount: 1, unit: 'serving' } }, E);

    const user = await (env as unknown as Env).DB.prepare('SELECT id, access_sub, email, timezone FROM users WHERE email = ?').bind(email).first<any>();
    const d = await coachDigest((env as unknown as Env).DB, user, '2026-11-13');
    // The chili dinner (40 g protein, 12 g fiber) is back on offer; the lentil soup came back this week, so it isn't.
    expect(d.ideas.meals_not_lately.map((m) => m.items)).toEqual([['turkey bean chili']]);
    expect(d.ideas.meals_not_lately[0]).toMatchObject({ meal_type: 'dinner', protein_g: 40, fiber_g: 12 });
    // Foods: chili, not the oil (too small to be a food idea) or the soup (eaten lately).
    expect(d.ideas.foods_not_lately.map((f) => f.name)).toEqual(['turkey bean chili']);
    expect(d.ideas.foods_not_lately[0]).toMatchObject({ times: 2, last_date: '2026-10-27', protein_g_per_time: 40, fiber_g_per_time: 12 });
    // Favorites: the bar was never eaten; toast is eaten all the time.
    expect(d.ideas.saved_not_lately).toEqual([{ name: 'usual bar', kind: 'favorite' }]);
  });

  it("keeps each coaching step's kind, foods and try note", () => {
    const r = validateReport({
      ...REPORT,
      coaching: [
        { title: 'Add beans to lunch', detail: 'Fiber is low.', kind: 'eat', foods: ['black beans'], try: { kind: 'new', text: 'A black bean bowl.' } },
        { title: 'Trim sesame chicken', detail: 'Top fat source.', kind: 'cut', foods: ['sesame chicken'], try: null },
        { title: 'Log lunch', detail: 'Often missing.', kind: 'whatever', foods: ['ignored'], try: 'A photo is enough.' },
      ],
    });
    expect(r.coaching[0]).toEqual({ title: 'Add beans to lunch', detail: 'Fiber is low.', kind: 'eat', foods: ['black beans'], try: { kind: 'new', text: 'A black bean bowl.' } });
    expect(r.coaching[1]).toEqual({ title: 'Trim sesame chicken', detail: 'Top fat source.', kind: 'cut', foods: ['sesame chicken'] });
    expect(r.coaching[2]).toMatchObject({ kind: 'habit', foods: [], try: { kind: 'familiar', text: 'A photo is enough.' } });
  });

  it('matches foods by whole words', () => {
    expect(sameFood('baked salmon fillet', 'salmon')).toBe(true);
    expect(sameFood('Eggs, scrambled', 'egg')).toBe(true);
    expect(sameFood('black beans', 'black bean')).toBe(true);
    expect(sameFood('eggplant', 'egg')).toBe(false);
    expect(sameFood('hamburger', 'ham')).toBe(false);
    expect(sameFood('licorice', 'rice')).toBe(false);
  });

  it('learns which steps were taken up, and rests the others', () => {
    const report = (date: string, coaching: object[]) => ({ log_date: date, report_json: JSON.stringify({ ...REPORT, coaching }) });
    const item = (log_date: string, display_name: string) => ({ log_date, display_name, status: 'completed', food_id: 'f' });
    const rows = [
      // Two weeks before Nov 1: sesame chicken 4 times.
      ...['10-20', '10-23', '10-26', '10-29'].map((d) => item(`2026-${d}`, 'Sesame Chicken')),
      // After Nov 1: baked salmon twice, sesame chicken once (a big cut), no lentils; toast every day.
      item('2026-11-03', 'baked salmon fillet'),
      item('2026-11-05', 'salmon'),
      item('2026-11-04', 'sesame chicken'),
      ...['11-02', '11-03', '11-04', '11-05', '11-06', '11-10', '11-12', '11-13'].map((d) => item(`2026-${d}`, 'toast')),
    ];
    const reports = [
      report('2026-11-01', [
        { title: 'Have salmon at dinner', detail: '', kind: 'eat', foods: ['salmon'] },
        { title: 'Trim sesame chicken', detail: '', kind: 'cut', foods: ['sesame chicken'] },
        { title: 'Try lentil soup', detail: '', kind: 'eat', foods: ['lentil soup'] },
        { title: 'Log lunch', detail: '', kind: 'habit', foods: [] },
      ]),
      // Too soon to tell: only one logged day since.
      report('2026-11-12', [{ title: 'Add Greek yogurt', detail: '', kind: 'eat', foods: ['greek yogurt'] }]),
      // An old report without kinds (before coach-v6) is skipped.
      report('2026-10-25', [{ title: 'Eat more fiber', detail: '' }]),
    ];
    const o = recommendationOutcomes(reports, rows, '2026-11-13');
    expect(o.taken_up.map((s) => s.title)).toEqual(['Have salmon at dinner', 'Trim sesame chicken']);
    expect(o.resting).toEqual([{ date: '2026-11-01', title: 'Try lentil soup', kind: 'eat', foods: ['lentil soup'], until: '2026-11-22' }]);
    expect(o.rested).toEqual([]);
    // Mid-week, salmon already counts as taken up, but lentils aren't judged until the week is over.
    const mid = recommendationOutcomes(reports, rows, '2026-11-06');
    expect(mid.taken_up.map((s) => s.title)).toContain('Have salmon at dinner');
    expect(mid.resting).toEqual([]);
    // After the rest it may come back.
    expect(recommendationOutcomes(reports, rows, '2026-11-25').rested.map((s) => s.title)).toEqual(['Try lentil soup']);
  });

  it('never checks up on earlier advice, and keeps resting advice out until its rest is over', async () => {
    for (const t of [
      'Did you try the lentil soup?',
      "You still haven't tried the chili",
      "You haven't swapped the Oreos yet",
      "You didn't pick up the salmon idea",
      'As I suggested, swap in beans',
    ])
      expect(followUpText(t), t).toBe(true);
    for (const t of ['Try lentil soup for lunch', "Your chili from Oct 27 hit 40 g, and you haven't had it in three weeks", 'You tried pistachios this week'])
      expect(followUpText(t), t).toBe(false);

    const { log, user } = await setup('coach-learn@example.test');
    for (const d of ['11-03', '11-05', '11-07', '11-09', '11-11', '11-13']) await log('lunch', `2026-${d}T12:00:00Z`);
    const lentils = { title: 'Add lentil soup at lunch', detail: 'Fiber is low.', kind: 'eat', foods: ['lentil soup'] };
    const seen: any[] = [];
    const answers = [
      { ...REPORT, headline: 'Lunch is steady at 45 g', coaching: [lentils] },
      { ...REPORT, headline: 'Fiber is the gap at lunch', coaching: [{ ...lentils, try: { kind: 'new', text: 'Did you try the soup yet?' } }] },
      { ...REPORT, headline: 'Fiber is the gap at lunch', coaching: [{ ...lentils, title: 'Have lentil soup tomorrow' }] },
      { ...REPORT, headline: 'Fiber is the gap at lunch', coaching: [{ title: 'Add beans to your rice', detail: 'Beans add fiber.', kind: 'eat', foods: ['black beans'] }] },
    ];
    const ai = {
      run: async (_m: string, input: { messages: { role: string; content: string }[] }) => {
        seen.push(input.messages);
        return { response: answers.shift() };
      },
    } as unknown as Ai;
    const runEnv = { ...(env as unknown as Env), HISTORY: undefined, AI: ai } as Env;
    await generateReport(runEnv, user, '2026-11-03', false);
    const r = await generateReport(runEnv, user, '2026-11-13', false);
    // A week of lunches without lentil soup: the step rests, and the coach heard about it.
    expect(JSON.parse(seen[1][1].content).recommendations.resting[0]).toMatchObject({ title: 'Add lentil soup at lunch', until: '2026-11-24' });
    expect(seen[2].at(-1).content).toMatch(/checks up on earlier advice/);
    expect(seen[3].at(-1).content).toMatch(/resting.*Add lentil soup at lunch.*2026-11-24/);
    expect(r.report?.coaching[0]?.title).toBe('Add beans to your rice');
    // Last resort drops only the check-up.
    const kept = withoutPlanNag({
      ...REPORT,
      coaching: [
        { title: 'Soup', detail: 'Did you try the soup?' },
        { title: 'Beans', detail: 'y' },
      ],
    } as any);
    expect(kept.coaching.map((c) => c.title)).toEqual(['Beans']);
  });
});
