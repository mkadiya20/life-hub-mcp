-- Audit text for a melatonin dose: the user's own words, mirroring `input_text` on every other
-- manual log table.
--
-- Prefixed rather than bare `input_text` because `sleep` is a two-writer table holding mostly
-- Garmin-sourced columns; an unqualified name would read as describing the night rather than the
-- dose, and further melatonin-scoped manual fields are expected to join it.
--
-- The Python sync's upsert never names this column, so it cannot overwrite it. The two-writer
-- rule holds here by construction rather than by a COALESCE.

ALTER TABLE sleep ADD COLUMN melatonin_input_text TEXT;
