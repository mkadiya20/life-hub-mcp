-- Life Hub — Garmin sleep summary table.
-- One row per night, sourced from `get_sleep_data` (dailySleepDTO + root scalars). This is the
-- Tier-1 summary (~20 scalars); the intraday Tier-2 time-series (HR/HRV/stress/SpO2/movement
-- curves, hundreds of points/night) are NOT stored here — the full raw JSON is archived
-- separately so any future field/curve stays re-extractable.
--
-- Written by the external `garmin-sync/` Python job over the D1 REST API (not the Worker
-- binding). Correlates with other log types by sharing `logical_date` (America/Toronto), same
-- as the rest of the schema — but derives it differently (see below).
--
-- `logical_date` uses WAKE-DATE attribution (Toronto calendar date of the main sleep block's
-- `sleepEndTimestampGMT`), NOT the 6am-Toronto nutrition cutoff. Sleep is an interval that
-- straddles midnight, so a point-in-time cutoff is the wrong tool. The GMT field is the one to
-- convert: the `*Local` epoch fields already have the offset baked in, so converting those
-- double-applies it. It is PRIMARY KEY, which
-- gives the UNIQUE constraint the write path's UPSERT (ON CONFLICT(logical_date)) relies on for
-- idempotent re-runs / backfill.
--
-- Absent fields for an otherwise-valid night are stored NULL, never 0 (a zero-filled row
-- poisons averages/correlations). A night with no main sleep block writes NO row at all.

CREATE TABLE sleep (
  logical_date          TEXT PRIMARY KEY,             -- DERIVED wake-date; join key + upsert key
  garmin_calendar_date  TEXT NOT NULL,                -- raw dailySleepDTO.calendarDate, reference only
  sleep_start_gmt       TEXT,                          -- ISO 8601 (from epoch-ms timestamps)
  sleep_end_gmt         TEXT,
  sleep_start_local     TEXT,
  sleep_end_local       TEXT,
  total_sleep_s         INTEGER,                       -- seconds; deep+light+rem+awake stages below
  deep_s                INTEGER,
  light_s               INTEGER,
  rem_s                 INTEGER,
  awake_s               INTEGER,
  sleep_score           INTEGER,                       -- sleepScores.overall.value (0-100)
  score_feedback        TEXT,                          -- e.g. POSITIVE_OPTIMAL_STRUCTURE
  resting_hr            INTEGER,                        -- bpm (root restingHeartRate)
  avg_hr                REAL,                           -- bpm during sleep (dailySleepDTO.avgHeartRate)
  avg_overnight_hrv     REAL,                           -- ms (root avgOvernightHrv)
  avg_respiration       REAL,                           -- breaths/min
  avg_sleep_stress      REAL,
  avg_spo2              REAL,                           -- percent
  lowest_spo2           INTEGER,                        -- percent
  restless_moments      INTEGER,                        -- root restlessMomentsCount
  awake_count           INTEGER,
  body_battery_change   INTEGER,                        -- root bodyBatteryChange (overnight delta)
  melatonin_mg          REAL,                           -- MANUAL, nullable — never from Garmin
  logged_at             TEXT NOT NULL,                  -- UTC ISO 8601 of the sync run
  source                TEXT NOT NULL DEFAULT 'garmin'
);
