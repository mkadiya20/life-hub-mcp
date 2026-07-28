-- Expand the sleep summary table. All nullable; existing row keeps NULLs until
-- re-synced. Two-writer table: nightly sync owns these columns, log_melatonin owns melatonin_mg.

ALTER TABLE sleep ADD COLUMN sleep_window_confirmed INTEGER;          -- 0/1
ALTER TABLE sleep ADD COLUMN sleep_window_confirmation_type TEXT;     -- *_final = settled
ALTER TABLE sleep ADD COLUMN unmeasurable_sleep_s INTEGER;

ALTER TABLE sleep ADD COLUMN sleep_need_baseline INTEGER;            -- minutes
ALTER TABLE sleep ADD COLUMN sleep_need_actual   INTEGER;
ALTER TABLE sleep ADD COLUMN sleep_need_feedback TEXT;

ALTER TABLE sleep ADD COLUMN deep_pct  REAL;
ALTER TABLE sleep ADD COLUMN rem_pct   REAL;
ALTER TABLE sleep ADD COLUMN light_pct REAL;

-- Sleep onset in minutes from 18:00 Toronto on the eve of logical_date. NULL on missing nights.
ALTER TABLE sleep ADD COLUMN bedtime_offset_min REAL;

-- From get_hrv_data; null/ONBOARDING during Garmin's HRV onboarding.
ALTER TABLE sleep ADD COLUMN hrv_baseline   REAL;
ALTER TABLE sleep ADD COLUMN hrv_weekly_avg REAL;
ALTER TABLE sleep ADD COLUMN hrv_status     TEXT;
