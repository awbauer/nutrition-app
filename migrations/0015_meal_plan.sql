-- Weekly meal plans: drafted by the AI nutritionist from the coach's latest advice, the user's targets,
-- and the meals, recipes and favorites they already eat, plus a few new recipes. Additive.
-- Nutrient numbers are computed from food database rows (familiar meals' logged items, new recipes'
-- matched ingredients), never written by the model.
CREATE TABLE meal_plan (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id),
  start_date         TEXT NOT NULL,              -- first log date planned
  days               INTEGER NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed')),
  attempts           INTEGER NOT NULL DEFAULT 0,
  options_json       TEXT,                       -- what the user asked for: variety, notes
  coach_report_date  TEXT,                       -- the coach report the plan was built on, if any
  model              TEXT,
  prompt_version     TEXT,
  brief_json         TEXT,                       -- what the model was given
  focus              TEXT,                       -- one or two sentences: what the week is built around
  targets_json       TEXT,                       -- daily targets the plan was built for
  error              TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX meal_plan_user ON meal_plan (user_id, created_at);

-- New recipes the plan suggests. Ingredients are matched to foods when the plan is made; saving one
-- creates a normal recipe (recipe table) and remembers it here.
CREATE TABLE meal_plan_recipe (
  id                TEXT PRIMARY KEY,
  plan_id           TEXT NOT NULL REFERENCES meal_plan(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id),
  name              TEXT NOT NULL,
  description       TEXT,
  servings          REAL NOT NULL,
  steps_json        TEXT NOT NULL,               -- ["step", ...]
  ingredients_json  TEXT NOT NULL,               -- [{display_name, food_id, food_name, amount, unit, grams, estimated}]
  saved_recipe_id   TEXT                         -- the recipe's food id once saved
);
CREATE INDEX meal_plan_recipe_plan ON meal_plan_recipe (plan_id);

-- One planned meal on one day. Components are familiar foods (as item references) or a plan recipe.
CREATE TABLE meal_plan_meal (
  id                TEXT PRIMARY KEY,
  plan_id           TEXT NOT NULL REFERENCES meal_plan(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id),
  log_date          TEXT NOT NULL,
  meal_type         TEXT NOT NULL,
  position          INTEGER NOT NULL,
  title             TEXT NOT NULL,
  why               TEXT,
  is_new            INTEGER NOT NULL DEFAULT 0,  -- built around a new recipe
  components_json   TEXT NOT NULL,
  nutrients_json    TEXT NOT NULL,               -- {ENERC_KCAL, PROCNT, FAT, CHOCDF, FIBTG} for the planned portion
  logged_intake_id  TEXT,                        -- the meal logged from it ('claim' while being logged)
  logged_at         TEXT
);
CREATE INDEX meal_plan_meal_plan ON meal_plan_meal (plan_id, log_date, position);
