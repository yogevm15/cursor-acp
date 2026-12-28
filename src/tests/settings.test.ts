import { describe, expect, it } from "vitest";
import { ADVERTISED_MODE_IDS, DEFAULT_MODE_ID, normalizeModeId } from "../settings.js";

describe("settings modes", () => {
	it("advertises auto-review as the primary agent mode", () => {
		expect(ADVERTISED_MODE_IDS).toEqual(["auto-review", "yolo", "ask", "plan"]);
		expect(DEFAULT_MODE_ID).toBe("auto-review");
	});

	it("normalizes auto-review ids and camelCase alias", () => {
		expect(normalizeModeId("auto-review")).toBe("auto-review");
		expect(normalizeModeId("default")).toBe("auto-review");
		expect(normalizeModeId("autoReview")).toBe("auto-review");
		expect(normalizeModeId("yolo")).toBe("yolo");
		expect(normalizeModeId("bypassPermissions")).toBeNull();
	});

	it("does not accept names that every object has", () => {
		expect(normalizeModeId("constructor")).toBeNull();
		expect(normalizeModeId("toString")).toBeNull();
	});
});
