/**
 * Meal plan (Coach screen → Meal plan): the AI nutritionist's week of meals, built on the coach's latest advice.
 *
 * Shows the week's focus and which coach report it came from, a day picker, each day's planned meals with
 * numbers against targets, and the plan's new recipes. One tap logs a planned meal; one tap saves a new
 * recipe to Foods → Recipes. Calls GET/POST /api/meal-plans and the log/save routes in
 * src/worker/routes/mealplan.ts; drafting runs in the background, so a pending plan is polled until it's done.
 */
import { Check, ChefHat, ChevronRight, RefreshCw, Sparkles, UtensilsCrossed } from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, type Intake, type MealPlan, type PlanMeal, type PlanRecipe, type PlanVariety, type Recipe } from '../api';
import { amountLabel, dayLabel, kcal, MEAL_LABEL, weight } from '../format';
import { useRefreshOnReturn } from '../refresh';
import { toast } from '../toast';
import { Sheet } from './Sheet';

interface Data {
  today: string;
  latest: MealPlan | null;
}

const VARIETY: [PlanVariety, string, string][] = [
  ['familiar', 'Mostly familiar', '1–2 new recipes'],
  ['balanced', 'Balanced', '2–4 new recipes'],
  ['adventurous', 'Adventurous', '4–6 new recipes'],
];
const POLL_MS = 4000;

export function MealPlanView(props: { onShowReport: () => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [form, setForm] = useState(false);
  const [recipe, setRecipe] = useState<PlanRecipe | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const poll = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = () =>
    api.get<Data>('/meal-plans').then((d) => {
      setData(d);
      const p = d.latest;
      if (p?.status === 'ready')
        setDay((cur) => (cur && cur >= p.start_date && cur <= p.end_date ? cur : d.today >= p.start_date && d.today <= p.end_date ? d.today : p.start_date));
      clearTimeout(poll.current);
      if (p?.status === 'pending') poll.current = setTimeout(load, POLL_MS);
    }, toast.error);
  useEffect(() => {
    load();
    return () => clearTimeout(poll.current);
  }, []);
  useRefreshOnReturn(load);

  async function draft(body: { variety: PlanVariety; request: string; start_date: string }) {
    try {
      const p = await api.post<MealPlan>('/meal-plans', { ...body, request: body.request.trim() || undefined });
      setForm(false);
      setData((d) => (d ? { ...d, latest: p } : d));
      await load();
    } catch (e) {
      toast.error(e instanceof ApiError && e.status === 409 ? 'A plan is already being drafted.' : e);
    }
  }

  async function log(m: PlanMeal) {
    setBusy(m.id);
    try {
      await api.post<Intake>(`/meal-plans/${data!.latest!.id}/meals/${m.id}/log`, {});
      const r = recipeOf(data!.latest!, m);
      toast.success(`Logged ${m.title}`, r && !r.saved_recipe_id ? { action: { label: 'Save recipe', onClick: () => save(r) } } : {});
      await load();
    } catch (e) {
      toast.error(e instanceof ApiError && e.status === 409 ? 'Already logged.' : e);
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function save(r: PlanRecipe) {
    setBusy(r.id);
    try {
      const saved = await api.post<Recipe>(`/meal-plans/${data!.latest!.id}/recipes/${r.id}/save`, {});
      toast.success(`Saved ${saved.name} to your recipes`);
      setRecipe((cur) => (cur?.id === r.id ? { ...cur, saved_recipe_id: saved.id } : cur));
      await load();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  }

  if (!data) return <div class="card h-56 animate-pulse" />;
  const p = data.latest;
  const formView = <PlanForm today={data.today} last={p?.options ?? null} onSubmit={draft} />;

  if (!p)
    return (
      <div class="card flex flex-col gap-4 p-5">
        <div class="flex flex-col items-center gap-2 text-center">
          <UtensilsCrossed size={36} strokeWidth={1.5} class="text-faint" aria-hidden="true" />
          <p class="display text-xl font-semibold">Plan your week</p>
          <p class="max-w-[24rem] text-sm text-ink-2">
            A nutritionist drafts 7 days of meals around your coach's latest advice and your targets: mostly meals you already eat, plus a few new recipes. Log any of them in one
            tap.
          </p>
        </div>
        {formView}
      </div>
    );

  if (p.status === 'pending')
    return (
      <div class="card flex flex-col items-center gap-3 px-6 py-10 text-center" aria-live="polite">
        <RefreshCw size={32} strokeWidth={1.5} class="animate-spin text-faint" aria-hidden="true" />
        <p class="display text-xl font-semibold">Drafting your week…</p>
        <p class="max-w-[20rem] text-sm text-ink-2">Picking meals from your log and looking up every new ingredient. This takes a minute or two; you can leave and come back.</p>
      </div>
    );

  const shown = p.days.find((d) => d.date === day) ?? p.days[0]!;
  return (
    <div class="flex flex-col gap-4">
      {p.status === 'failed' ? (
        <div class="card flex flex-col gap-3 p-5">
          <p class="font-semibold">The plan couldn't be drafted</p>
          <p class="text-sm text-ink-2">Something went wrong on our side. Try again in a minute.</p>
          {formView}
        </div>
      ) : (
        <section class="card flex flex-col gap-2 p-5">
          <div class="flex items-start justify-between gap-3">
            <p class="eyebrow">
              {dayLabel(p.start_date, data.today)} – {dayLabel(p.end_date, data.today)}
            </p>
            <button class="btn-quiet -mt-2 -mr-2 shrink-0 text-sm" onClick={() => setForm(true)}>
              <RefreshCw size={15} /> New plan
            </button>
          </div>
          {p.focus && <h2 class="display text-xl leading-snug font-semibold">{p.focus}</h2>}
          {p.coach ? (
            <button class="flex items-center gap-1 text-left text-sm text-ink-2" onClick={props.onShowReport}>
              <Sparkles size={14} class="shrink-0 text-accent" aria-hidden="true" />
              <span>
                Built on the coach's report from {dayLabel(p.coach.report_date, data.today).toLowerCase()}: “{p.coach.headline}”
              </span>
            </button>
          ) : (
            <p class="text-sm text-ink-2">Built on your targets and recent days. The coach's daily report will sharpen the next one.</p>
          )}
        </section>
      )}

      {p.status === 'ready' && (
        <>
          <div class="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="radiogroup" aria-label="Day">
            {p.days.map((d) => {
              const done = d.meals.length > 0 && d.meals.every((m) => m.logged);
              return (
                <button role="radio" aria-checked={d.date === shown.date} class={`shrink-0 ${d.date === shown.date ? 'chip-on' : 'chip'}`} onClick={() => setDay(d.date)}>
                  {dayLabel(d.date, data.today) === 'Today' ? 'Today' : new Date(`${d.date}T12:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric' })}
                  {done && <Check size={13} class="ml-1 inline" aria-label="all logged" />}
                </button>
              );
            })}
          </div>

          <DayTotals totals={shown.totals} targets={p.targets} />

          <ul class="grid gap-2 md:grid-cols-2">
            {shown.meals.map((m) => (
              <PlannedMeal meal={m} recipe={recipeOf(p, m)} busy={busy === m.id} onLog={() => log(m)} onRecipe={setRecipe} />
            ))}
          </ul>
          {!shown.meals.length && <p class="card p-4 text-sm text-ink-2">Nothing planned for this day.</p>}

          {p.recipes.length > 0 && (
            <section class="flex flex-col gap-2">
              <p class="eyebrow">New recipes this week</p>
              <ul class="card divide-y divide-line">
                {p.recipes.map((r) => (
                  <li class="flex items-center gap-3 px-4 py-3">
                    <button class="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => setRecipe(r)}>
                      <ChefHat size={18} class="shrink-0 text-faint" aria-hidden="true" />
                      <span class="min-w-0 flex-1">
                        <span class="block truncate text-sm font-semibold">{r.name}</span>
                        <span class="num block text-xs text-ink-2">
                          {kcal(r.per_serving.ENERC_KCAL)} kcal · {Math.round(r.per_serving.PROCNT ?? 0)} g protein a serving · makes {r.servings}
                        </span>
                      </span>
                      <ChevronRight size={18} class="shrink-0 text-faint" aria-hidden="true" />
                    </button>
                    {r.saved_recipe_id ? (
                      <span class="flex shrink-0 items-center gap-1 text-xs text-ink-2">
                        <Check size={14} class="text-sage" /> Saved
                      </span>
                    ) : (
                      <button class="btn-ghost shrink-0 px-3 py-1.5 text-sm" disabled={busy === r.id} onClick={() => save(r)}>
                        Save
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      <Sheet open={form} onClose={() => setForm(false)} title="New meal plan">
        {form && <PlanForm today={data.today} last={p.options} onSubmit={draft} replaces />}
      </Sheet>
      <Sheet open={!!recipe} onClose={() => setRecipe(null)} title={recipe?.name ?? 'Recipe'}>
        {recipe && <RecipeDetail recipe={recipe} busy={busy === recipe.id} onSave={() => save(recipe)} />}
      </Sheet>
    </div>
  );
}

const recipeOf = (p: MealPlan, m: PlanMeal) => {
  const c = m.components.find((c) => c.kind === 'recipe');
  return c && c.kind === 'recipe' ? (p.recipes.find((r) => r.id === c.recipe_id) ?? null) : null;
};

function PlanForm(props: {
  today: string;
  last: MealPlan['options'];
  replaces?: boolean;
  onSubmit: (b: { variety: PlanVariety; request: string; start_date: string }) => Promise<void>;
}) {
  const [variety, setVariety] = useState<PlanVariety>(props.last?.variety ?? 'balanced');
  const [request, setRequest] = useState(props.last?.request ?? '');
  const [start, setStart] = useState(props.today);
  const [sending, setSending] = useState(false);
  const tomorrow = new Date(`${props.today}T12:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const starts: [string, string][] = [
    [props.today, 'Today'],
    [tomorrow.toISOString().slice(0, 10), 'Tomorrow'],
  ];
  return (
    <form
      class="flex flex-col gap-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setSending(true);
        await props.onSubmit({ variety, request, start_date: start });
        setSending(false);
      }}
    >
      <fieldset class="flex flex-col gap-2">
        <legend class="eyebrow mb-2">How adventurous</legend>
        <div class="flex flex-wrap gap-2" role="radiogroup">
          {VARIETY.map(([v, label, sub]) => (
            <button type="button" role="radio" aria-checked={variety === v} class={variety === v ? 'chip-on' : 'chip'} onClick={() => setVariety(v)} title={sub}>
              {label}
            </button>
          ))}
        </div>
        <p class="text-xs text-ink-2">{VARIETY.find(([v]) => v === variety)![2]}, the rest from meals you already eat.</p>
      </fieldset>
      <fieldset class="flex flex-col gap-2">
        <legend class="eyebrow mb-2">Starting</legend>
        <div class="segmented w-48" role="radiogroup">
          {starts.map(([d, label]) => (
            <button type="button" class="seg" role="radio" aria-checked={start === d} onClick={() => setStart(d)}>
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <label class="flex flex-col gap-2">
        <span class="eyebrow">Anything to plan around?</span>
        <textarea
          class="input min-h-[4.5rem] resize-none"
          maxLength={500}
          placeholder="No fish, cooking for two on weekends, quick lunches at work…"
          value={request}
          onInput={(e) => setRequest((e.target as HTMLTextAreaElement).value)}
        />
      </label>
      <button class="btn-primary" type="submit" disabled={sending}>
        <Sparkles size={18} /> {sending ? 'Starting…' : props.replaces ? 'Draft a new week' : 'Draft my week'}
      </button>
    </form>
  );
}

/** The day's planned numbers against targets; more than 10% off is called out, since the plan is meant to hit them. */
function DayTotals(props: { totals: Record<string, number>; targets: Record<string, number> }) {
  const k = props.totals.ENERC_KCAL ?? 0;
  const p = props.totals.PROCNT ?? 0;
  const kT = props.targets.ENERC_KCAL;
  const pT = props.targets.PROCNT;
  const off =
    kT && Math.abs(k - kT) > kT * 0.1 ? `${kcal(Math.abs(k - kT))} kcal ${k > kT ? 'over' : 'under'} target` : pT && p < pT * 0.9 ? `${Math.round(pT - p)} g protein short` : null;
  return (
    <section class="card flex flex-wrap items-baseline gap-x-5 gap-y-1 px-4 py-3" aria-label="Planned for the day">
      <p class="num text-sm">
        <span class="text-lg font-semibold">{kcal(k)}</span>
        <span class="text-ink-2"> {kT ? `of ${kcal(kT)} kcal` : 'kcal'}</span>
      </p>
      <p class="num text-sm">
        <span class="text-lg font-semibold">{Math.round(p)} g</span>
        <span class="text-ink-2"> {pT ? `of ${Math.round(pT)} g protein` : 'protein'}</span>
      </p>
      {off && <p class="w-full text-xs text-mustard">{off}: add a snack or adjust a portion when you log.</p>}
    </section>
  );
}

function PlannedMeal(props: { meal: PlanMeal; recipe: PlanRecipe | null; busy: boolean; onLog: () => void; onRecipe: (r: PlanRecipe) => void }) {
  const m = props.meal;
  const uncounted = props.recipe ? props.recipe.ingredients.filter((i) => !i.food_id).length : 0;
  const fam = m.components.find((c) => c.kind === 'familiar');
  const badge = m.is_new
    ? props.recipe?.saved_recipe_id
      ? 'New · saved'
      : 'New'
    : fam && fam.kind === 'familiar'
      ? fam.source === 'recipe'
        ? 'Your recipe'
        : fam.source === 'favorite'
          ? 'Favorite'
          : fam.times_60d > 1
            ? `Had ${fam.times_60d}× lately`
            : 'From your log'
      : '';
  return (
    <li class="card flex flex-col gap-2 p-4">
      <div class="flex items-center justify-between gap-2">
        <p class="eyebrow">{MEAL_LABEL[m.meal_type]}</p>
        {badge && <span class={`rounded-full px-2 py-0.5 text-xs font-medium ${m.is_new ? 'bg-accent-soft text-accent-ink' : 'bg-sunken text-ink-2'}`}>{badge}</span>}
      </div>
      <p class="leading-snug font-semibold">{m.title}</p>
      <p class="text-sm">{portions(m).join(', ')}</p>
      {m.why && <p class="text-sm text-ink-2">{m.why}</p>}
      <p class="num text-xs text-faint">
        {kcal(m.nutrients.ENERC_KCAL)} kcal · {Math.round(m.nutrients.PROCNT ?? 0)} g protein
      </p>
      {uncounted > 0 && (
        <p class="text-xs text-mustard">
          {uncounted === 1 ? '1 ingredient' : `${uncounted} ingredients`} not found in the food databases and not counted: add {uncounted === 1 ? 'it' : 'them'} when you log.
        </p>
      )}
      <div class="mt-1 flex gap-2">
        {m.logged ? (
          <span class="inline-flex items-center gap-1 rounded-full bg-sunken px-3 py-1.5 text-sm font-medium text-ink-2">
            <Check size={15} class="text-sage" /> Logged
          </span>
        ) : (
          <button class="btn-primary px-4 py-1.5 text-sm" disabled={props.busy} onClick={props.onLog}>
            {props.busy ? 'Logging…' : 'Log it'}
          </button>
        )}
        {props.recipe && (
          <button class="btn-ghost px-4 py-1.5 text-sm" onClick={() => props.onRecipe(props.recipe!)}>
            <ChefHat size={15} /> Recipe
          </button>
        )}
      </div>
    </li>
  );
}

/** What logging the meal adds, in amounts: the planned portion of each part, not just its name. */
function portions(m: PlanMeal): string[] {
  return m.components.flatMap((c) =>
    c.kind === 'recipe'
      ? [`${amountLabel(c.servings, 'serving')} of ${c.name}`]
      : c.items.map((i) => `${amountLabel(i.amount, i.unit)}${i.unit === 'serving' ? ' of' : ''} ${i.display_name ?? c.name}`),
  );
}

function RecipeDetail(props: { recipe: PlanRecipe; busy: boolean; onSave: () => void }) {
  const r = props.recipe;
  return (
    <div class="flex flex-col gap-4">
      {r.description && <p class="text-sm text-ink-2">{r.description}</p>}
      <p class="num text-sm">
        Makes {r.servings} {r.servings === 1 ? 'serving' : 'servings'} · {kcal(r.per_serving.ENERC_KCAL)} kcal and {Math.round(r.per_serving.PROCNT ?? 0)} g protein each
      </p>
      <section>
        <p class="eyebrow mb-2">Ingredients for {r.servings === 1 ? 'one serving' : `all ${r.servings} servings`}</p>
        <ul class="flex flex-col gap-1.5 text-sm">
          {r.ingredients.map((i) => (
            <li class="flex justify-between gap-3">
              <span>
                {amountLabel(i.amount, i.unit)} {i.display_name}
                {!i.food_id && <span class="ml-1 text-xs text-mustard">not in the food databases, not counted</span>}
              </span>
              <span class="num shrink-0 text-ink-2">{i.grams ? weight(i.grams) : '–'}</span>
            </li>
          ))}
        </ul>
      </section>
      {r.steps.length > 0 && (
        <section>
          <p class="eyebrow mb-2">Steps</p>
          <ol class="flex list-decimal flex-col gap-1.5 pl-5 text-sm">
            {r.steps.map((s) => (
              <li>{s}</li>
            ))}
          </ol>
        </section>
      )}
      {r.saved_recipe_id ? (
        <p class="flex items-center gap-1 text-sm text-ink-2">
          <Check size={16} class="text-sage" /> Saved to Foods → Recipes. Planned meals with it log a serving of your recipe.
        </p>
      ) : (
        <button class="btn-primary" disabled={props.busy} onClick={props.onSave}>
          <ChefHat size={18} /> {props.busy ? 'Saving…' : 'Save to my recipes'}
        </button>
      )}
    </div>
  );
}
