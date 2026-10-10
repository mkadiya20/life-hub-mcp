-- Life Hub — reviewing a strength session.
--
-- Both columns are written by the Worker's review tool and never by the sync.
--
-- `reviewed_at` also decides who owns the session's sets. While it is NULL the sync upserts and
-- prunes them from Garmin's list. Once it is set the sync leaves them alone, because a review
-- corrects a set by writing over Garmin's columns and the next run would write them back.

ALTER TABLE strength_sessions ADD COLUMN note TEXT;          -- free text from the wearer
ALTER TABLE strength_sessions ADD COLUMN reviewed_at TEXT;   -- UTC ISO 8601; NULL = not reviewed
