# Code map

Where each feature lives, and how to debug the deployed app. Start here before searching the tree.
Paths are relative to the repo root. `src/worker/` is the Worker (API, queue, cron). `web/src/` is the PWA. Web code imports some worker libs directly (e.g. `units.ts`).

## By feature

| Feature | Screen (web) | Server |
| --- | --- | --- |
| Logging by photo, voice or text | `components/LogSheet.tsx`, `Recorder.tsx`, `image.ts`; progress in `analysis.ts` | `routes/log.ts` → queue → `lib/jobs.ts` → `lib/ai.ts` (model calls) → `lib/pipeline.ts` → `lib/matcher.ts` |
| Clarifying questions | `components/Questions.tsx` | built in `lib/pipeline.ts`, answered in `routes/log.ts` |
| Manual food search | `components/AddFood.tsx`; versions of a chain item are grouped in `variants.ts` | `GET /api/foods` in `routes/foods.ts` (history, local, USDA and FatSecret together) |
| Amount and size picker (portion chips, units) | `components/AmountEditor.tsx`, labels in `amounts.ts` | the conversion is in `lib/units.ts` (`toGrams`, `sizesFor`, `foodKind`) and is shared with the web |
| Editing a logged item | `components/ItemSheet.tsx`, `MealEdit.tsx` | `routes/items.ts`, `routes/intake.ts`; history in `lib/events.ts` |
| Today (totals, meals) | `components/Today.tsx`, `Summary.tsx`, `MealCard.tsx` | `routes/day.ts`; the day boundary is in `lib/dates.ts` |
| Week and weight chart | `components/Week.tsx`, `Weight.tsx` | `routes/progress.ts` (weight, goals) |
| Targets | `components/Targets.tsx` | `routes/progress.ts`, `lib/energy.ts`, `lib/goals.ts` |
| Favorites, recent, frequent | `components/Favorites.tsx`, `FavoriteStar.tsx`, `favorites.ts` | `lib/favorites.ts`, `lib/quick.ts` |
| My foods and nutrition labels | `components/MyFoods.tsx` | `routes/foods.ts`, `lib/label.ts` |
| Recipes | `components/Recipes.tsx` | `routes/recipes.ts`, `lib/recipes.ts` |
| Coach | `components/CoachView.tsx` | `routes/coach.ts`, `lib/coach.ts` (nightly, from the cron) |
| Food graph | `components/GraphView.tsx` | `routes/graph.ts`, `lib/graph.ts` |
| Reminders and push | `components/Reminders.tsx`, `push.ts` | `routes/push.ts`, `lib/reminders.ts`, `lib/webpush.ts` |
| Offline logging | `queue.ts` (IndexedDB) | — |
| Settings, export | `components/SettingsView.tsx`, `Export.tsx` | `routes/settings.ts`, `lib/settings.ts`, `routes/export.ts` |
| Claude (MCP tools) | — | `src/worker/mcp.ts` (`search_foods`, `log_food`, …), OAuth in `routes/authorize.ts` |

## Food data

- **Matching** a described food to a database entry has three parts:
  - `lib/matcher.ts` gathers the candidates;
  - `lib/scoring.ts` and `lib/decide.ts` rank them;
  - every weight and word list is in `lib/match-config.ts`. Changing it changes `MATCHER_VERSION`.
- **USDA** is in `lib/usda.ts` and **Open Food Facts** (barcodes) is in `lib/off.ts`. Both are per 100 g.
- **FatSecret** (`lib/fatsecret.ts`) covers restaurant chains. Quirks:
  - The key may lack Premier search. `search()` then falls back to the Basic search and fetches each hit.
  - Many chain items list only "1 serving" with no weight. `normaliseFatSecret` estimates the weight from the macros and labels the portion "(weight estimated)". The serving's own nutrients stay exact. Drinks without a weight are dropped.
  - Menu items often come once per bread or size ("Beach Club (Unwich)", "(8-Inch French Bread)"). The search screen groups them (`web/src/variants.ts`); each version stays its own food.
- **Nutrients** are keyed by INFOODS code (`lib/nutrients.ts`) and stored per 100 g. They come from the databases, never from the model.

## AI

- Model ids live in settings (`lib/settings.ts`, overridable per user). Fallback models are `FALLBACK_MODELS` in `lib/ai.ts`.
- **Text parsing** (`parseText`):
  - It asks for `response_format: json_object` on the first try only. Workers AI's JSON mode has broken before: Llama 3.3 returned `{"items":":[{"}`. So the retry goes out without it, and an empty first answer is retried too.
  - Any parse failure shows the user "couldn't read that meal". The real reason is only in the logs.
- **Queue jobs** retry (`max_retries` in `wrangler.jsonc`). Item writes must be guarded by status (`requireStatus`) because a job can run twice.

## Debugging production

All read-only. Writes need the user (see AGENTS.md).

- **Errors.** Use Workers Observability (the Cloudflare observability MCP, or the dashboard) on the `nutrition-app` service.
  - The MCP's events view can fail to parse queue-consumer logs. A calculations query grouped by `$metadata.message` and `$metadata.error`, with level `error` or `warn`, works.
  - Queue job failures are logged as `intake job error <intake id>` with a stack trace.
- **Data.** Run `npx wrangler d1 execute nutrition --remote --json --command "SELECT …"`. Meals stuck in analysis have `status = 'preparation'`, and `pending_json` holds the user-facing error. The table has `updated_at`, not `created_at`.
- **Reproducing a model answer.** Bundle a small script that imports `parserMessages` and `modelOptions` from `lib/ai.ts` (esbuild to a scratch dir). POST the same body to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/<model>`, using the token from `npx wrangler auth token`. Compare runs with and without `response_format`.
- **FatSecret.** The same approach works: import `FatSecretClient` and load the keys from `.dev.vars` (`set -a; . ./.dev.vars`). Never print the keys.
- **Deploys.** Merging to `main` triggers Workers Builds. `npx wrangler deployments list --json` shows when the new version went out.

## Golden matcher set

See README → Development. `npm run golden` rewrites `test/fixtures/golden-matches.json` without Prettier formatting. Run `npm run format` afterwards, or `git checkout` the file if no case changed.
