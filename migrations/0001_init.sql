-- Life Hub — initial D1 schema.
-- Table-per-domain; log types correlate by sharing `logical_date` (no cross-log FKs).
-- Envelope columns (id, stem, logical_date, logged_at, updated_at, source, tags) are
-- inlined on each header table. `id` (ULID) is the stable identity + tool-facing key;
-- `stem` (YYYY-MM-DD-HHMMSS[-N]) is retained UNIQUE as the new-write idempotency guard.
-- One-to-many arrays (meal items, mock misses/tasks/weaknesses) are normalized into child
-- tables so analytics can filter/GROUP BY their columns. `tags` stays a JSON string.
--
-- D1 does NOT enforce foreign keys by default; the FK/ON DELETE CASCADE declarations below
-- are documentation only. Child rows are deleted explicitly in the same batch as the parent.

-- ========== NUTRITION ==========
CREATE TABLE meals (
  id            TEXT PRIMARY KEY,               -- ULID
  stem          TEXT NOT NULL UNIQUE,           -- 'YYYY-MM-DD-HHMMSS' (+ -N)
  logical_date  TEXT NOT NULL,                  -- YYYY-MM-DD (6am-Toronto rule)
  logged_at     TEXT NOT NULL,                  -- UTC ISO 8601
  updated_at    TEXT,                           -- UTC ISO 8601, set on edit
  source        TEXT NOT NULL DEFAULT 'claude',
  tags          TEXT NOT NULL DEFAULT '[]',     -- JSON array
  meal          TEXT,                           -- breakfast|lunch|dinner|snack (nullable)
  confidence    TEXT NOT NULL,                  -- low|medium|high
  input_text    TEXT NOT NULL,
  -- derived entry totals (code-computed on write; NULL for carbs/fat when no item reported them):
  calories      REAL NOT NULL CHECK (calories >= 0),
  protein_g     REAL NOT NULL CHECK (protein_g >= 0),
  carbs_g       REAL,
  fat_g         REAL
);
CREATE INDEX idx_meals_date ON meals(logical_date);

CREATE TABLE meal_items (
  meal_id   TEXT NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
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

-- ========== BODYWEIGHT (flat) ==========
CREATE TABLE weight (
  id            TEXT PRIMARY KEY,
  stem          TEXT NOT NULL UNIQUE,
  logical_date  TEXT NOT NULL,
  logged_at     TEXT NOT NULL,
  updated_at    TEXT,
  source        TEXT NOT NULL DEFAULT 'claude',
  tags          TEXT NOT NULL DEFAULT '[]',
  weight_lbs    REAL NOT NULL CHECK (weight_lbs > 0),
  waist_in      REAL,
  body_fat_pct  REAL,
  notes         TEXT,
  input_text    TEXT
);
CREATE INDEX idx_weight_date ON weight(logical_date);

-- ========== VITALS (flat) ==========
-- BP all-or-nothing + at-least-one-measurement invariant stays in adapter assertVitals
-- (spans multiple columns; not a clean single-row CHECK).
CREATE TABLE vitals (
  id             TEXT PRIMARY KEY,
  stem           TEXT NOT NULL UNIQUE,
  logical_date   TEXT NOT NULL,
  logged_at      TEXT NOT NULL,
  updated_at     TEXT,
  source         TEXT NOT NULL DEFAULT 'claude',
  tags           TEXT NOT NULL DEFAULT '[]',
  systolic_mmhg  REAL,
  diastolic_mmhg REAL,
  resting_hr_bpm REAL,
  notes          TEXT,
  input_text     TEXT
);
CREATE INDEX idx_vitals_date ON vitals(logical_date);

-- ========== TCF MOCKS (header + children + weaknesses grandchild) ==========
-- TEMPORARY/disposable: these tables retire when French prep is done. Don't over-invest.
CREATE TABLE mocks (
  id               TEXT PRIMARY KEY,
  stem             TEXT NOT NULL UNIQUE,
  logical_date     TEXT NOT NULL,
  logged_at        TEXT NOT NULL,
  updated_at       TEXT,
  source           TEXT NOT NULL DEFAULT 'claude',
  tags             TEXT NOT NULL DEFAULT '[]',
  mock_id          TEXT NOT NULL,               -- human label, e.g. BonTCF-CE-03
  section          TEXT NOT NULL,               -- reading|listening|writing
  score            REAL NOT NULL CHECK (score >= 0),
  questions_total  INTEGER,                     -- MCQ only
  notes            TEXT,
  input_text       TEXT
);
CREATE INDEX idx_mocks_date ON mocks(logical_date);
CREATE INDEX idx_mocks_section ON mocks(section);

CREATE TABLE mock_misses (                      -- reading/listening
  mock_id_fk  TEXT NOT NULL REFERENCES mocks(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  q_number    INTEGER NOT NULL,                 -- 1-based; drives fatigue/thirds analysis
  result      TEXT NOT NULL,                    -- wrong|slow
  category    TEXT NOT NULL,                    -- speed|vocab|inference|grammar|distractor|detail|mishearing|other
  key_term    TEXT,
  note        TEXT,
  PRIMARY KEY (mock_id_fk, seq)
);
CREATE INDEX idx_mock_misses_cat ON mock_misses(category);

CREATE TABLE mock_tasks (                        -- writing
  mock_id_fk  TEXT NOT NULL REFERENCES mocks(id) ON DELETE CASCADE,
  task_number INTEGER NOT NULL,                 -- 1-based
  task_score  REAL NOT NULL,
  note        TEXT,
  PRIMARY KEY (mock_id_fk, task_number)
);

CREATE TABLE mock_task_weaknesses (             -- the array-within-array
  mock_id_fk  TEXT NOT NULL,
  task_number INTEGER NOT NULL,
  criterion   TEXT NOT NULL,                    -- task_response|coherence|vocab_range|grammar|register|other
  PRIMARY KEY (mock_id_fk, task_number, criterion),
  FOREIGN KEY (mock_id_fk, task_number)
    REFERENCES mock_tasks(mock_id_fk, task_number) ON DELETE CASCADE
);
CREATE INDEX idx_task_weak_crit ON mock_task_weaknesses(criterion);
