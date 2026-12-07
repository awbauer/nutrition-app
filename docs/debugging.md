# Debugging the deployed app

How to find out what went wrong in production without changing anything. Writes to production need the user (see AGENTS.md). To find where something lives in the code, use `npm run map` (see AGENTS.md → Finding your way).

## Errors

- **Workers Observability** (the Cloudflare observability MCP, or the dashboard) on the `nutrition-app` service.
- The MCP's events view can fail to parse queue-consumer logs. A calculations query works: group by `$metadata.message` and `$metadata.error`, filtered to level `error` or `warn`.
- Queue job failures are logged as `intake job error <intake id>`, with a stack trace.
- The user sees only a generic message such as "couldn't read that meal". The real reason is only in the logs.

## Data

- Read-only queries: `npx wrangler d1 execute nutrition --remote --json --command "SELECT …"`.
- Meals stuck in analysis have `status = 'preparation'`, and `pending_json` holds the error the user saw.
- `nutrition_intake` has `updated_at`, not `created_at`.

## Reproducing a model answer

1. Bundle a small script with esbuild into a scratch directory. It imports `parserMessages` and `modelOptions` from `src/worker/lib/ai.ts`.
2. POST the same body to `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/<model>`, using the token from `npx wrangler auth token`.
3. Compare runs with and without `response_format`. Workers AI's JSON mode has broken before for one model while plain text still worked.

## FatSecret

- Import `FatSecretClient` from `src/worker/lib/fatsecret.ts` and load the keys from `.dev.vars` (`set -a; . ./.dev.vars; set +a`). Never print the keys.
- Its `call()` method gives the raw API response, to compare with what normalisation keeps.

## Deploys

- Merging to `main` triggers Workers Builds.
- `npx wrangler deployments list --json` shows when the new version went out.

## Golden matcher set

`npm run golden` (see README → Development) rewrites `test/fixtures/golden-matches.json` without Prettier formatting. Run `npm run format` afterwards, or `git checkout` the file if no case changed.
