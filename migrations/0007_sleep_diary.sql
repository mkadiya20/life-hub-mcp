-- Sleep diary: the behavioural layer Garmin cannot observe.
--
-- Its own table rather than columns on `sleep`, because `sleep` writes NO ROW for a night with
-- no main sleep block — and a night spent in bed without sleeping is exactly what `attempted`
-- exists to record. Columns on `sleep` would leave the most diagnostically useful nights
-- nowhere to go.
--
-- Keyed on the WAKE date, matching `sleep`, so the two join on `logical_date`. This is NOT the
-- 6am-Toronto rule the event tables use.
--
-- All columns but `attempted` are nullable: a partial diary is worth more than a complete
-- schema too annoying to fill in. The record is accreted through the day, so writes are
-- column-scoped upserts (see src/daily-record.ts) rather than whole-row replacements.
--
-- Timestamps are full ISO 8601 WITH OFFSET (e.g. 2026-08-10T23:47:00-04:00), matching
-- sleep.sleep_start_local. A diary night straddles midnight — into bed at 11pm, awake at 9am —
-- so a bare time of day could not be ordered.

CREATE TABLE sleep_diary (
  logical_date           TEXT PRIMARY KEY,       -- WAKE date, YYYY-MM-DD
  attempted              INTEGER NOT NULL,       -- 0/1: did sleep get attempted at all
  got_into_bed           TEXT,
  attempted_sleep_at     TEXT,                   -- lights out / stopped trying to stay awake
  could_have_stopped_at  TEXT,                   -- when the delaying activity could have ended
  delay_reason           TEXT,                   -- free text; adherence beats a taxonomy
  est_onset_latency_min  INTEGER,
  remembered_awakenings  INTEGER,
  est_awake_minutes      INTEGER,
  final_wake_at          TEXT,
  out_of_bed_at          TEXT,
  daytime_rating         INTEGER,                -- 1-5 subjective next-day restoration
  input_text             TEXT,                   -- user's original message, verbatim
  logged_at              TEXT NOT NULL,          -- UTC ISO 8601, first write
  updated_at             TEXT,                   -- UTC ISO 8601, every later write
  source                 TEXT NOT NULL DEFAULT 'claude'
);

-- Returns to bed and naps share this table: identical shape, and a return to bed after final
-- waking often IS a nap. `kind` keeps them distinguishable without a second near-identical table.
--
-- D1 enforces this foreign key, including the cascade — so a diary row must exist before its
-- intervals are inserted, and deleting one takes its intervals with it.
CREATE TABLE sleep_diary_intervals (
  logical_date TEXT NOT NULL REFERENCES sleep_diary(logical_date) ON DELETE CASCADE,
  kind         TEXT NOT NULL,                    -- return_to_bed | nap
  seq          INTEGER NOT NULL,                 -- order within kind for that night
  start_at     TEXT NOT NULL,
  end_at       TEXT,                             -- NULL while still in progress / not recalled
  note         TEXT,
  PRIMARY KEY (logical_date, kind, seq)
);

CREATE INDEX idx_sleep_diary_intervals_kind ON sleep_diary_intervals(kind);
