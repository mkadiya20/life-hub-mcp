-- Life Hub — the exercise list and the training program.
--
-- Reference data: nothing here is logged. These tables say what the training is meant to be,
-- and are edited in place by the Worker's program tools.
--
-- An exercise is tied to exactly one Garmin catalog name, and a strength set belongs to the
-- exercise whose name it carries. Nothing is stored on the set. Where Garmin has no name for a
-- machine, the row takes the nearest unused name and `name` says what it is.

CREATE TABLE exercises (
  id               TEXT PRIMARY KEY,      -- short slug, e.g. barbell_bench_press
  name             TEXT NOT NULL,         -- what the wearer calls it
  garmin_category  TEXT NOT NULL,
  garmin_exercise  TEXT NOT NULL,         -- always a specific exercise, never the category alone
  -- How a recorded weight reads. `assisted` means the weight is help, so lower is harder.
  weight_kind      TEXT NOT NULL CHECK (weight_kind IN ('added', 'bodyweight', 'assisted')),
  UNIQUE (garmin_category, garmin_exercise)
);

-- The workouts, in rotation order.
CREATE TABLE program_workouts (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  position  INTEGER NOT NULL UNIQUE
);

-- One row per slot. `exercise_id` is the option currently in use.
CREATE TABLE program_slots (
  workout_id   TEXT NOT NULL REFERENCES program_workouts (id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,
  exercise_id  TEXT NOT NULL REFERENCES exercises (id),
  sets         INTEGER NOT NULL CHECK (sets > 0),
  reps_min     INTEGER NOT NULL CHECK (reps_min > 0),
  reps_max     INTEGER NOT NULL CHECK (reps_max >= reps_min),
  PRIMARY KEY (workout_id, position)
);

-- A slot's exercises in order of preference. Rank 0 is the main one; the rest are alternatives.
CREATE TABLE program_slot_options (
  workout_id   TEXT NOT NULL,
  position     INTEGER NOT NULL,
  rank         INTEGER NOT NULL,
  exercise_id  TEXT NOT NULL REFERENCES exercises (id),
  PRIMARY KEY (workout_id, position, rank),
  UNIQUE (workout_id, position, exercise_id),
  FOREIGN KEY (workout_id, position) REFERENCES program_slots (workout_id, position) ON DELETE CASCADE
);

INSERT INTO exercises (id, name, garmin_category, garmin_exercise, weight_kind) VALUES
  ('barbell_bench_press', 'Barbell bench press', 'BENCH_PRESS', 'BARBELL_BENCH_PRESS', 'added'),
  ('dumbbell_bench_press', 'Dumbbell bench press', 'BENCH_PRESS', 'DUMBBELL_BENCH_PRESS', 'added'),
  ('smith_machine_bench_press', 'Smith machine bench press', 'BENCH_PRESS', 'SMITH_MACHINE_BENCH_PRESS', 'added'),
  ('barbell_shoulder_press', 'Barbell shoulder press', 'SHOULDER_PRESS', 'BARBELL_SHOULDER_PRESS', 'added'),
  ('dumbbell_shoulder_press', 'Dumbbell shoulder press', 'SHOULDER_PRESS', 'DUMBBELL_SHOULDER_PRESS', 'added'),
  ('smith_machine_overhead_press', 'Smith machine overhead press', 'SHOULDER_PRESS', 'SMITH_MACHINE_OVERHEAD_PRESS', 'added'),
  ('seated_cable_row', 'Seated cable row', 'ROW', 'SEATED_CABLE_ROW', 'added'),
  ('dumbbell_row', 'Dumbbell row', 'ROW', 'DUMBBELL_ROW', 'added'),
  ('barbell_row', 'Barbell row', 'ROW', 'BARBELL_ROW', 'added'),
  ('lat_pulldown', 'Lat pulldown', 'PULL_UP', 'LAT_PULLDOWN', 'added'),
  ('close_grip_lat_pulldown', 'Close-grip lat pulldown', 'PULL_UP', 'CLOSE_GRIP_LAT_PULLDOWN', 'added'),
  ('pull_up', 'Pull-up', 'PULL_UP', 'PULL_UP', 'bodyweight'),
  ('dumbbell_lateral_raise', 'Dumbbell lateral raise', 'LATERAL_RAISE', 'DUMBBELL_LATERAL_RAISE', 'added'),
  ('cable_lateral_raise', 'One-arm cable lateral raise', 'LATERAL_RAISE', 'ONE_ARM_CABLE_LATERAL_RAISE', 'added'),
  ('seated_lateral_raise', 'Seated lateral raise', 'LATERAL_RAISE', 'SEATED_LATERAL_RAISE', 'added'),
  ('barbell_curl', 'Barbell curl', 'CURL', 'BARBELL_BICEPS_CURL', 'added'),
  ('dumbbell_curl', 'Dumbbell biceps curl', 'CURL', 'DUMBBELL_BICEPS_CURL', 'added'),
  ('hammer_curl', 'Dumbbell hammer curl', 'CURL', 'DUMBBELL_HAMMER_CURL', 'added'),
  ('triceps_pushdown', 'Triceps pushdown', 'TRICEPS_EXTENSION', 'TRICEPS_PRESSDOWN', 'added'),
  ('rope_pressdown', 'Rope pressdown', 'TRICEPS_EXTENSION', 'ROPE_PRESSDOWN', 'added'),
  ('overhead_triceps_extension', 'Overhead dumbbell triceps extension', 'TRICEPS_EXTENSION', 'OVERHEAD_DUMBBELL_TRICEPS_EXTENSION', 'added'),
  ('barbell_deadlift', 'Barbell deadlift', 'DEADLIFT', 'BARBELL_DEADLIFT', 'added'),
  ('romanian_deadlift', 'Romanian deadlift', 'DEADLIFT', 'ROMANIAN_DEADLIFT', 'added'),
  ('dumbbell_deadlift', 'Dumbbell deadlift', 'DEADLIFT', 'DUMBBELL_DEADLIFT', 'added'),
  ('leg_press', 'Leg press', 'SQUAT', 'LEG_PRESS', 'added'),
  ('goblet_squat', 'Goblet squat', 'SQUAT', 'GOBLET_SQUAT', 'added'),
  ('barbell_back_squat', 'Barbell back squat', 'SQUAT', 'BARBELL_BACK_SQUAT', 'added'),
  ('leg_curl', 'Leg curl', 'LEG_CURL', 'LEG_CURL', 'added'),
  ('swiss_ball_leg_curl', 'Swiss-ball leg curl', 'LEG_CURL', 'SWISS_BALL_HIP_RAISE_AND_LEG_CURL', 'bodyweight'),
  ('standing_calf_raise', 'Standing calf raise', 'CALF_RAISE', 'STANDING_CALF_RAISE', 'added'),
  ('seated_calf_raise', 'Seated calf raise', 'CALF_RAISE', 'SEATED_CALF_RAISE', 'added'),
  ('single_leg_calf_raise', 'Single-leg dumbbell calf raise', 'CALF_RAISE', 'SINGLE_LEG_STANDING_DUMBBELL_CALF_RAISE', 'added'),
  ('ab_crunch_machine', 'Ab crunch machine', 'CRUNCH', 'WEIGHTED_CRUNCH', 'added'),
  ('cable_crunch', 'Cable crunch', 'CRUNCH', 'CABLE_CRUNCH', 'added'),
  ('floor_crunch', 'Crunch on the floor', 'CRUNCH', 'CRUNCH', 'bodyweight'),
  ('assisted_dip', 'Assisted dip', 'TRICEPS_EXTENSION', 'BODY_WEIGHT_DIP', 'assisted');

INSERT INTO program_workouts (id, name, position) VALUES
  ('upper', 'Upper', 0),
  ('lower', 'Lower', 1);

INSERT INTO program_slots (workout_id, position, exercise_id, sets, reps_min, reps_max) VALUES
  ('upper', 0, 'barbell_bench_press', 3, 6, 10),
  ('upper', 1, 'barbell_shoulder_press', 2, 8, 12),
  ('upper', 2, 'seated_cable_row', 3, 8, 12),
  ('upper', 3, 'lat_pulldown', 2, 8, 12),
  ('upper', 4, 'dumbbell_lateral_raise', 2, 12, 20),
  ('upper', 5, 'barbell_curl', 2, 10, 15),
  ('upper', 6, 'triceps_pushdown', 2, 10, 15),
  ('lower', 0, 'barbell_deadlift', 3, 5, 8),
  ('lower', 1, 'leg_press', 3, 8, 12),
  ('lower', 2, 'leg_curl', 2, 10, 15),
  ('lower', 3, 'standing_calf_raise', 2, 10, 20),
  ('lower', 4, 'ab_crunch_machine', 2, 10, 15);

INSERT INTO program_slot_options (workout_id, position, rank, exercise_id) VALUES
  ('upper', 0, 0, 'barbell_bench_press'),
  ('upper', 0, 1, 'dumbbell_bench_press'),
  ('upper', 0, 2, 'smith_machine_bench_press'),
  ('upper', 1, 0, 'barbell_shoulder_press'),
  ('upper', 1, 1, 'dumbbell_shoulder_press'),
  ('upper', 1, 2, 'smith_machine_overhead_press'),
  ('upper', 2, 0, 'seated_cable_row'),
  ('upper', 2, 1, 'dumbbell_row'),
  ('upper', 2, 2, 'barbell_row'),
  ('upper', 3, 0, 'lat_pulldown'),
  ('upper', 3, 1, 'close_grip_lat_pulldown'),
  ('upper', 3, 2, 'pull_up'),
  ('upper', 4, 0, 'dumbbell_lateral_raise'),
  ('upper', 4, 1, 'cable_lateral_raise'),
  ('upper', 4, 2, 'seated_lateral_raise'),
  ('upper', 5, 0, 'barbell_curl'),
  ('upper', 5, 1, 'dumbbell_curl'),
  ('upper', 5, 2, 'hammer_curl'),
  ('upper', 6, 0, 'triceps_pushdown'),
  ('upper', 6, 1, 'rope_pressdown'),
  ('upper', 6, 2, 'overhead_triceps_extension'),
  ('lower', 0, 0, 'barbell_deadlift'),
  ('lower', 0, 1, 'romanian_deadlift'),
  ('lower', 0, 2, 'dumbbell_deadlift'),
  ('lower', 1, 0, 'leg_press'),
  ('lower', 1, 1, 'goblet_squat'),
  ('lower', 1, 2, 'barbell_back_squat'),
  ('lower', 2, 0, 'leg_curl'),
  ('lower', 2, 1, 'swiss_ball_leg_curl'),
  ('lower', 3, 0, 'standing_calf_raise'),
  ('lower', 3, 1, 'seated_calf_raise'),
  ('lower', 3, 2, 'single_leg_calf_raise'),
  ('lower', 4, 0, 'ab_crunch_machine'),
  ('lower', 4, 1, 'cable_crunch'),
  ('lower', 4, 2, 'floor_crunch');
