-- Life Hub — move three category-only strength labels onto the specific exercise.
--
-- A review can label a set with a Garmin category and no exercise. An entry in `exercises`
-- always names a specific exercise, so those sets belong to none. The wearer confirmed what
-- each of these three was. Only reviewed sessions are touched: a review is what makes a label
-- theirs, and any other category-only label is the watch's guess.

UPDATE strength_sets SET garmin_exercise = 'BARBELL_SHOULDER_PRESS'
WHERE garmin_category = 'SHOULDER_PRESS' AND garmin_exercise IS NULL
  AND activity_id IN (SELECT activity_id FROM strength_sessions WHERE reviewed_at IS NOT NULL);

UPDATE strength_sets SET garmin_exercise = 'DUMBBELL_LATERAL_RAISE'
WHERE garmin_category = 'LATERAL_RAISE' AND garmin_exercise IS NULL
  AND activity_id IN (SELECT activity_id FROM strength_sessions WHERE reviewed_at IS NOT NULL);

-- The ab crunch machine, which Garmin has no name for and which `exercises` files under
-- WEIGHTED_CRUNCH. Sessions recorded in another time zone were a different crunch.
UPDATE strength_sets SET garmin_exercise = 'WEIGHTED_CRUNCH'
WHERE garmin_category = 'CRUNCH' AND garmin_exercise IS NULL
  AND activity_id IN (
    SELECT activity_id FROM strength_sessions
    WHERE reviewed_at IS NOT NULL AND time_zone = 'America/New_York'
  );
