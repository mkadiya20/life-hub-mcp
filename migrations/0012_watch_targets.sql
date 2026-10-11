-- Life Hub — next targets and the two workouts Life Hub keeps on the watch.
--
-- The sync's `watch` step works targets out afresh on every run from the program, the
-- sessions and any override, publishes the two workouts to Garmin, and records here what it
-- published. Nothing in the `watch_*` tables is a running state: each run rewrites it.

-- The smallest weight change the equipment allows, in pounds.
ALTER TABLE exercises ADD COLUMN weight_step_lb REAL NOT NULL DEFAULT 5;

-- How a slot is laid out on the watch. These follow the slot, so an alternative inherits them.
ALTER TABLE program_slots ADD COLUMN rest_kind TEXT NOT NULL DEFAULT 'timed'
  CHECK (rest_kind IN ('press', 'timed'));          -- 'press' waits for the wearer
ALTER TABLE program_slots ADD COLUMN rest_s INTEGER NOT NULL DEFAULT 120;
ALTER TABLE program_slots ADD COLUMN warmup INTEGER NOT NULL DEFAULT 0;         -- lighter sets first
ALTER TABLE program_slots ADD COLUMN open_last_set INTEGER NOT NULL DEFAULT 0;  -- as many as possible

UPDATE program_slots SET rest_kind = 'press'
WHERE (workout_id = 'upper' AND position IN (0, 1)) OR (workout_id = 'lower' AND position IN (0, 1));
UPDATE program_slots SET warmup = 1 WHERE position = 0;
UPDATE program_slots SET open_last_set = 1
WHERE (workout_id = 'upper' AND position IN (4, 5, 6)) OR (workout_id = 'lower' AND position IN (2, 3, 4));

-- Written only by the sync. `garmin_workout_id` is the one workout on Garmin this row owns;
-- the sync updates that workout in place and touches no other.
ALTER TABLE program_workouts ADD COLUMN garmin_workout_id INTEGER;
ALTER TABLE program_workouts ADD COLUMN published_at TEXT;       -- last successful update, UTC
ALTER TABLE program_workouts ADD COLUMN published_hash TEXT;     -- of the payload last sent, to skip a no-op
ALTER TABLE program_workouts ADD COLUMN publish_error TEXT;      -- NULL once an update succeeds
ALTER TABLE program_workouts ADD COLUMN publish_failed_at TEXT;

-- What each exercise's target is, as of the last run. Written only by the sync.
CREATE TABLE watch_targets (
  exercise_id    TEXT PRIMARY KEY REFERENCES exercises (id) ON DELETE CASCADE,
  base_weight_g  REAL,              -- the weight the rule arrived at; NULL when there is none yet
  weight_g       REAL,              -- what the note shows: the base, lighter after time away
  reason         TEXT NOT NULL,     -- why the base is what it is
  flagged        INTEGER NOT NULL DEFAULT 0,   -- the last session could not be used as recorded
  activity_id    INTEGER,           -- the session the base was last read from
  last_reps      TEXT,              -- reps at the last session's working weight, e.g. '9/8/7'
  last_weight_g  REAL,              -- that working weight; NULL for bodyweight
  last_done      TEXT,              -- UTC start of the last session that included it
  computed_at    TEXT NOT NULL
);

-- Every layout of a workout that was sent to Garmin. A recorded set names the step it came
-- from by index, and an index only means something against the layout on the watch at the time.
CREATE TABLE watch_workout_versions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  workout_id         TEXT NOT NULL REFERENCES program_workouts (id) ON DELETE CASCADE,
  garmin_workout_id  INTEGER NOT NULL,
  published_at       TEXT NOT NULL,
  steps              TEXT NOT NULL    -- JSON list of {index, slot, exercise_id, role, sets, reps_max}
);

CREATE INDEX watch_workout_versions_workout ON watch_workout_versions (garmin_workout_id, published_at);

-- A weight the wearer set by hand. Written only by the Worker; the sync reads it as an event.
CREATE TABLE exercise_target_overrides (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  exercise_id  TEXT NOT NULL REFERENCES exercises (id) ON DELETE CASCADE,
  weight_g     REAL NOT NULL,
  set_at       TEXT NOT NULL
);

CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Off until the first update has been run by hand and seen on the watch.
INSERT INTO settings (key, value) VALUES ('watch_updates', 'off');
