-- Drop three artifacts of the pre-D1 markdown store from the four event tables.
--
--   stem   — the markdown filename. Nothing reads it, and it never deduplicated: a UNIQUE
--            collision bumped the stem to `-N` and inserted anyway.
--   tags   — Obsidian grouping. Written from a per-adapter constant, stored as JSON, parsed
--            back on read, never queried.
--   meals.calories / protein_g / carbs_g / fat_g — a stored aggregate of `meal_items`. A
--            markdown file had to carry its own summary; D1 can sum the items at read time.
--            Verified lossless first: across 130 meals / 480 items, SUM(item.macro * qty)
--            reproduces every header total (worst delta 0.05, float noise from 1dp rounding),
--            every meal has items, and the nullable carbs/fat semantics agree exactly.
--
-- Recreate rather than ALTER: SQLite refuses DROP COLUMN on a column backed by an index
-- (`stem` carries an implicit unique index on all four tables) or named in a CHECK
-- (`meals.calories`, `meals.protein_g`).
--
-- ORDER MATTERS, and not for the usual reason. D1 *does* honour ON DELETE CASCADE: dropping a
-- parent table performs an implicit DELETE that cascades and empties its children. Verified by
-- running an earlier draft of this migration against local D1 with a seeded meal — `meal_items`
-- went to zero. So every child is copied to its replacement and the ORIGINAL child is dropped
-- BEFORE its parent. By the time a parent is dropped, nothing references it and the cascade has
-- nothing to reach. Deepest child first, since mock_task_weaknesses references mock_tasks.
--
-- Foreign keys are preserved, not removed: they are load-bearing here, which is exactly why the
-- ordering is what it is.

-- meals + meal_items --------------------------------------------------------------------
CREATE TABLE meals_new (
  id            TEXT PRIMARY KEY,               -- ULID
  logical_date  TEXT NOT NULL,                  -- YYYY-MM-DD (6am-Toronto rule)
  logged_at     TEXT NOT NULL,                  -- UTC ISO 8601
  updated_at    TEXT,                           -- UTC ISO 8601, set on edit
  source        TEXT NOT NULL DEFAULT 'claude',
  meal          TEXT,                           -- breakfast|lunch|dinner|snack (nullable)
  confidence    TEXT NOT NULL,                  -- low|medium|high
  input_text    TEXT NOT NULL
);
INSERT INTO meals_new (id, logical_date, logged_at, updated_at, source, meal, confidence, input_text)
  SELECT id, logical_date, logged_at, updated_at, source, meal, confidence, input_text FROM meals;

CREATE TABLE meal_items_new (
  meal_id   TEXT NOT NULL REFERENCES meals_new(id) ON DELETE CASCADE,
  seq       INTEGER NOT NULL,                   -- preserves item order within the meal
  name      TEXT NOT NULL,
  qty       REAL NOT NULL,                      -- number of units; multiplies the per-unit macros
  unit      TEXT,
  calories  REAL NOT NULL,                      -- PER-UNIT
  protein_g REAL NOT NULL,                      -- PER-UNIT
  carbs_g   REAL,                               -- PER-UNIT, nullable
  fat_g     REAL,                               -- PER-UNIT, nullable
  PRIMARY KEY (meal_id, seq)
);
INSERT INTO meal_items_new SELECT * FROM meal_items;

DROP TABLE meal_items;
DROP TABLE meals;
ALTER TABLE meals_new RENAME TO meals;
ALTER TABLE meal_items_new RENAME TO meal_items;
CREATE INDEX idx_meals_date ON meals(logical_date);

-- weight (no children) ------------------------------------------------------------------
CREATE TABLE weight_new (
  id            TEXT PRIMARY KEY,
  logical_date  TEXT NOT NULL,
  logged_at     TEXT NOT NULL,
  updated_at    TEXT,
  source        TEXT NOT NULL DEFAULT 'claude',
  weight_lbs    REAL NOT NULL CHECK (weight_lbs > 0),
  waist_in      REAL,
  body_fat_pct  REAL,
  notes         TEXT,
  input_text    TEXT
);
INSERT INTO weight_new (id, logical_date, logged_at, updated_at, source, weight_lbs, waist_in, body_fat_pct, notes, input_text)
  SELECT id, logical_date, logged_at, updated_at, source, weight_lbs, waist_in, body_fat_pct, notes, input_text FROM weight;
DROP TABLE weight;
ALTER TABLE weight_new RENAME TO weight;
CREATE INDEX idx_weight_date ON weight(logical_date);

-- vitals (no children) ------------------------------------------------------------------
CREATE TABLE vitals_new (
  id             TEXT PRIMARY KEY,
  logical_date   TEXT NOT NULL,
  logged_at      TEXT NOT NULL,
  updated_at     TEXT,
  source         TEXT NOT NULL DEFAULT 'claude',
  systolic_mmhg  REAL,
  diastolic_mmhg REAL,
  resting_hr_bpm REAL,
  notes          TEXT,
  input_text     TEXT
);
INSERT INTO vitals_new (id, logical_date, logged_at, updated_at, source, systolic_mmhg, diastolic_mmhg, resting_hr_bpm, notes, input_text)
  SELECT id, logical_date, logged_at, updated_at, source, systolic_mmhg, diastolic_mmhg, resting_hr_bpm, notes, input_text FROM vitals;
DROP TABLE vitals;
ALTER TABLE vitals_new RENAME TO vitals;
CREATE INDEX idx_vitals_date ON vitals(logical_date);

-- mocks + three children ----------------------------------------------------------------
CREATE TABLE mocks_new (
  id               TEXT PRIMARY KEY,
  logical_date     TEXT NOT NULL,
  logged_at        TEXT NOT NULL,
  updated_at       TEXT,
  source           TEXT NOT NULL DEFAULT 'claude',
  mock_id          TEXT NOT NULL,               -- human label, e.g. BonTCF-CE-03
  section          TEXT NOT NULL,               -- reading|listening|writing
  score            REAL NOT NULL CHECK (score >= 0),
  questions_total  INTEGER,                     -- MCQ only
  notes            TEXT,
  input_text       TEXT
);
INSERT INTO mocks_new (id, logical_date, logged_at, updated_at, source, mock_id, section, score, questions_total, notes, input_text)
  SELECT id, logical_date, logged_at, updated_at, source, mock_id, section, score, questions_total, notes, input_text FROM mocks;

CREATE TABLE mock_misses_new (                  -- reading/listening
  mock_id_fk  TEXT NOT NULL REFERENCES mocks_new(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  q_number    INTEGER NOT NULL,                 -- 1-based; drives fatigue/thirds analysis
  result      TEXT NOT NULL,                    -- wrong|slow
  category    TEXT NOT NULL,
  key_term    TEXT,
  note        TEXT,
  PRIMARY KEY (mock_id_fk, seq)
);
INSERT INTO mock_misses_new SELECT * FROM mock_misses;

CREATE TABLE mock_tasks_new (                    -- writing
  mock_id_fk  TEXT NOT NULL REFERENCES mocks_new(id) ON DELETE CASCADE,
  task_number INTEGER NOT NULL,                 -- 1-based
  task_score  REAL NOT NULL,
  note        TEXT,
  PRIMARY KEY (mock_id_fk, task_number)
);
INSERT INTO mock_tasks_new SELECT * FROM mock_tasks;

CREATE TABLE mock_task_weaknesses_new (         -- the array-within-array
  mock_id_fk  TEXT NOT NULL,
  task_number INTEGER NOT NULL,
  criterion   TEXT NOT NULL,
  PRIMARY KEY (mock_id_fk, task_number, criterion),
  FOREIGN KEY (mock_id_fk, task_number)
    REFERENCES mock_tasks_new(mock_id_fk, task_number) ON DELETE CASCADE
);
INSERT INTO mock_task_weaknesses_new SELECT * FROM mock_task_weaknesses;

DROP TABLE mock_task_weaknesses;
DROP TABLE mock_tasks;
DROP TABLE mock_misses;
DROP TABLE mocks;
ALTER TABLE mocks_new RENAME TO mocks;
ALTER TABLE mock_misses_new RENAME TO mock_misses;
ALTER TABLE mock_tasks_new RENAME TO mock_tasks;
ALTER TABLE mock_task_weaknesses_new RENAME TO mock_task_weaknesses;
CREATE INDEX idx_mocks_date ON mocks(logical_date);
CREATE INDEX idx_mocks_section ON mocks(section);
CREATE INDEX idx_mock_misses_cat ON mock_misses(category);
CREATE INDEX idx_task_weak_crit ON mock_task_weaknesses(criterion);
