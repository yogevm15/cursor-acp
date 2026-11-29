import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildLocalAgentOptions, LOCAL_SETTING_SOURCES } from "../cursor-sdk-local-options.js";

function runtimeSources(directory: string): string {
	return readdirSync(directory)
		.filter((name) => name.endsWith(".js"))
		.map((name) => readFileSync(join(directory, name), "utf8"))
		.join("\n");
}

describe("Cursor SDK native global attribution support", () => {
	it("enables the user setting source so @cursor/sdk loads global cli-config.json attribution", () => {
		expect(LOCAL_SETTING_SOURCES).toContain("user");
		expect(buildLocalAgentOptions("/tmp/workspace", true).settingSources).toContain("user");
	});

	it("ships native cli-config.json attribution loading in every JavaScript runtime variant", () => {
		const esmEntry = fileURLToPath(import.meta.resolve("@cursor/sdk"));
		const distDirectory = resolve(dirname(esmEntry), "..");
		const variants = [
			runtimeSources(join(distDirectory, "esm")),
			runtimeSources(join(distDirectory, "cjs")),
			readFileSync(join(distDirectory, "bundled", "index.js"), "utf8"),
		];

		for (const source of variants) {
			expect(source).toContain("attributionConfigProvider");
			expect(source).toContain("cli-config.json");
			expect(source).toContain("attributeCommitsToAgent");
			expect(source).toContain("attributePRsToAgent");
		}
	});
});
