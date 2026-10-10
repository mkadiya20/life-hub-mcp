-- Life Hub — Garmin strength sessions and their sets.
--
-- A third shape beside events and daily records: many rows per date like an event, but the
-- identity is Garmin's `activityId` and the writer is the external `garmin-sync/` job, over the
-- D1 REST API. These tables are outside the adapter registry, so `get_entries` and
-- `delete_entry` never see them.
--
-- `logical_date` is the 6am-Toronto day of the session's start instant, the same rule the event
-- tables use, so a session joins that day's meals. It is derived from `startTimeGMT`; the
-- watch's own clock (`start_local`) follows the wearer's timezone and is kept for reference.
--
-- Every column here is Garmin's. Nothing derived is stored: set counts, rep totals and volume
-- are computed on read. Absent values are NULL, never 0.

CREATE TABLE strength_sessions (
  activity_id        INTEGER PRIMARY KEY,   -- Garmin activityId; upsert key
  logical_date       TEXT NOT NULL,         -- 6am-Toronto day of start_gmt
  start_gmt          TEXT NOT NULL,         -- ISO 8601 UTC
  start_local        TEXT,                  -- the watch's wall clock, no offset
  time_zone          TEXT,                  -- Garmin timeZoneId
  name               TEXT,
  duration_s         REAL,
  avg_hr             REAL,
  max_hr             REAL,
  calories           REAL,
  garmin_workout_id  INTEGER,               -- NULL unless done from a Garmin workout
  feel               INTEGER,               -- summaryDTO.directWorkoutFeel, 0-100; NULL if unanswered
  effort             INTEGER,               -- summaryDTO.directWorkoutRpe, 10-100; NULL if unanswered
  logged_at          TEXT NOT NULL,         -- UTC ISO 8601 of the sync run
  source             TEXT NOT NULL DEFAULT 'garmin'
);

CREATE INDEX strength_sessions_logical_date ON strength_sessions (logical_date);

-- One row per working set. Garmin's REST rows are folded into `rest_after_s` on the set before.
--
-- A set is identified by when it started. Garmin's own `messageIndex` is nulled on every row
-- once a session is edited in Garmin Connect, and an ordinal would renumber when a set is
-- deleted. `startTime` survives edits. A set added by hand in the app carries the wall-clock
-- time it was added, so it sorts after the session it belongs to.
CREATE TABLE strength_sets (
  activity_id         INTEGER NOT NULL REFERENCES strength_sessions (activity_id) ON DELETE CASCADE,
  start_gmt           TEXT NOT NULL,        -- ISO 8601 UTC; identity within the session
  duration_s          REAL,
  rest_after_s        REAL,                 -- NULL after the last set
  reps                INTEGER,              -- NULL when Garmin recorded 0 or none
  weight_g            REAL,                 -- grams; NULL when Garmin sent none, 0 or -1
  garmin_category     TEXT,                 -- exercises[0].category; 'UNKNOWN' when undetected
  garmin_exercise     TEXT,                 -- exercises[0].name; often NULL
  garmin_probability  REAL,
  wkt_step_index      INTEGER,              -- non-NULL when the set came from a workout step
  PRIMARY KEY (activity_id, start_gmt)
);
