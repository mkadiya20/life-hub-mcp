/**
 * Garmin's exercise catalog: the vocabulary a strength set's label is written in, and the
 * muscles each exercise trains. A watch workout produces these names, and a corrected label has
 * to be one of them.
 *
 * `garmin-exercises.json` is generated from Garmin's public `Exercises.json`, as category ->
 * exercise -> muscles. A label is a category alone or a category with one of its exercises;
 * only the second kind has muscles.
 */
import catalog from "@/garmin-exercises.json";

export interface Muscles {
	primary: string[];
	secondary: string[];
}

const exercisesByCategory: Record<string, Record<string, Muscles>> = catalog;

const SEARCH_LIMIT = 40;

export const garminCategories: string[] = Object.keys(exercisesByCategory);

export function isGarminCategory(category: string): boolean {
	return Object.hasOwn(exercisesByCategory, category);
}

/** Whether the pair is a label Garmin has. An absent exercise asks about the category alone. */
export function isGarminExercise(category: string, exercise?: string): boolean {
	if (!isGarminCategory(category)) return false;
	return exercise === undefined || Object.hasOwn(exercisesByCategory[category], exercise);
}

/** The muscles Garmin lists for an exercise, or undefined when it has no such exercise. */
export function garminMuscles(category: string, exercise: string): Muscles | undefined {
	return isGarminExercise(category, exercise) ? exercisesByCategory[category][exercise] : undefined;
}

export interface ExerciseMatch {
	category: string;
	exercise: string;
}

export interface ExerciseSearch {
	categories: string[];
	exercises: ExerciseMatch[];
	/** True when more exercises matched than are returned. */
	truncated: boolean;
}

/**
 * Labels whose category or name contains every word of the query. Shortest names first, since
 * the plain form of a movement is usually the shortest one.
 */
export function searchGarminExercises(query: string): ExerciseSearch {
	const words = query
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((w) => w !== "");
	if (words.length === 0) return { categories: [], exercises: [], truncated: false };

	const matches = (text: string) => words.every((w) => text.toLowerCase().includes(w));

	const exercises = Object.entries(exercisesByCategory)
		.flatMap(([category, byName]) =>
			Object.keys(byName).map((exercise) => ({ category, exercise })),
		)
		.filter(({ category, exercise }) => matches(`${category} ${exercise}`))
		.sort((a, b) => a.exercise.length - b.exercise.length);

	return {
		categories: garminCategories.filter(matches),
		exercises: exercises.slice(0, SEARCH_LIMIT),
		truncated: exercises.length > SEARCH_LIMIT,
	};
}
