import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Mirrors the `@/*` path mapping in tsconfig.json so tests import the same way src does.
// Tests live in tests/ mirroring src/, matching garmin-sync's `testpaths = ["tests"]`.
export default defineConfig({
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
		},
	},
	test: {
		include: ["tests/**/*.test.ts"],
	},
});
