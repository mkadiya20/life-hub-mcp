-- One-time repair: normalize legacy meal_items to the per-unit convention.
--
-- Background: early nutrition entries (pre ~2026-07-05, but interleaved — so this is keyed on
-- arithmetic, NOT a date) stored the ALREADY-MULTIPLIED entry total in each item's macro field,
-- with `qty` used descriptively. Later entries store true per-unit macros that multiply by qty.
-- Meal HEADER totals are correct in both cases (they were stored, not recomputed), so no read
-- path is wrong today. This repair makes `item_macro * qty` reconstruct the intended value for
-- every row, so the whole meal_items table follows one convention (needed once item-level
-- queries / run_analysis land).
--
-- Selection is per-meal and deterministic: a meal needs repair iff Σ(item*qty) ≠ header while
-- Σ(item) == header. For those meals, divide each item's macros by its own qty. Meals already
-- on the per-unit convention (Σ(item*qty) == header) are left untouched. qty is never changed.
--
-- Safety: headers are not touched; a snapshot exists at backups/pre-repair-20260718.sql and R2
-- remains the original source. Idempotent — after running, no meal satisfies the predicate, so a
-- re-run is a no-op.

UPDATE meal_items
SET
  calories  = calories  / qty,
  protein_g = protein_g / qty,
  carbs_g   = CASE WHEN carbs_g IS NULL THEN NULL ELSE carbs_g / qty END,
  fat_g     = CASE WHEN fat_g   IS NULL THEN NULL ELSE fat_g   / qty END
WHERE meal_id IN (
  SELECT m.id
  FROM meals m
  JOIN meal_items mi ON mi.meal_id = m.id
  GROUP BY m.id
  HAVING ABS(SUM(mi.calories * mi.qty) - m.calories) >= 1
     AND ABS(SUM(mi.calories)          - m.calories) <  1
);
