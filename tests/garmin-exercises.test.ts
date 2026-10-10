import { describe, expect, it } from "vitest";
import { garminCategories, isGarminExercise, searchGarminExercises } from "@/garmin-exercises";

describe("isGarminExercise", () => {
	it("accepts a category alone and a category with one of its exercises", () => {
		expect(isGarminExercise("BENCH_PRESS")).toBe(true);
		expect(isGarminExercise("BENCH_PRESS", "DUMBBELL_BENCH_PRESS")).toBe(true);
	});

	it("refuses an exercise filed under another category", () => {
		expect(isGarminExercise("ROW", "LAT_PULLDOWN")).toBe(false);
		expect(isGarminExercise("PULL_UP", "LAT_PULLDOWN")).toBe(true);
	});

	it("refuses names Garmin does not have, UNKNOWN among them", () => {
		expect(isGarminExercise("CHEST_PRESS_MACHINE")).toBe(false);
		expect(isGarminExercise("BENCH_PRESS", "CHEST_PRESS_MACHINE")).toBe(false);
		expect(isGarminExercise("UNKNOWN")).toBe(false);
		expect(isGarminExercise("toString")).toBe(false);
	});

	it("holds Garmin's 47 categories", () => {
		expect(garminCategories).toHaveLength(47);
	});
});

describe("searchGarminExercises", () => {
	it("matches on every word, across category and name, in any case", () => {
		const { exercises } = searchGarminExercises("Lat pulldown");

		expect(exercises[0]).toEqual({ category: "PULL_UP", exercise: "LAT_PULLDOWN" });
		expect(exercises.every((e) => e.exercise.includes("LAT_PULLDOWN"))).toBe(true);
	});

	it("finds an exercise by its category when the name does not say it", () => {
		const { exercises } = searchGarminExercises("squat leg press");

		expect(exercises).toContainEqual({ category: "SQUAT", exercise: "LEG_PRESS" });
	});

	it("lists matching categories, which are labels in their own right", () => {
		expect(searchGarminExercises("curl").categories).toEqual(["CURL", "LEG_CURL"]);
	});

	it("caps a broad search and says so", () => {
		const result = searchGarminExercises("press");

		expect(result.exercises).toHaveLength(40);
		expect(result.truncated).toBe(true);
	});

	it("returns nothing for an empty or unmatched query", () => {
		expect(searchGarminExercises("  ")).toEqual({
			categories: [],
			exercises: [],
			truncated: false,
		});
		expect(searchGarminExercises("zzzz").exercises).toEqual([]);
	});
});
