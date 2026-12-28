import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { environmentKeyName } from "../cursor-sdk-config.js";

/** Answers like the Cursor API and keeps the key of each account request. */
const accountKeys: (string | undefined)[] = [];
const server = createServer((request, response) => {
	if (request.url === "/v1/me") {
		accountKeys.push(request.headers.authorization);
	}
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify({ apiKeyName: "test", accessToken: "session" }));
});
let home: string;

beforeAll(async () => {
	home = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-keys-"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("CURSOR_BACKEND_URL", `http://127.0.0.1:${port}`);
});

afterAll(async () => {
	vi.unstubAllEnvs();
	server.closeAllConnections();
	server.close();
	await rm(home, { recursive: true, force: true });
});

describe("environmentKeyName", () => {
	it("names the key that the SDK uses", async () => {
		const emptyFile = path.join(home, "empty");
		const keyFile = path.join(home, "key");
		await writeFile(emptyFile, "\n");
		await writeFile(keyFile, "from-file\n");
		vi.stubEnv("GROK_BUILD_API_KEY", " ");
		vi.stubEnv("CURSOR_API_KEY", "");
		vi.stubEnv("CURSOR_API_KEY_FILE", emptyFile);
		vi.stubEnv("CURSOR_SERVICE_ACCOUNT_KEY", "");
		// The SDK reads the URL of the server when it is loaded.
		const { Cursor } = await import("@cursor/sdk");

		await expect(Cursor.me()).rejects.toMatchObject({ code: "unauthenticated" });
		expect(environmentKeyName()).toBeUndefined();

		// Each of these has priority over the ones before it.
		for (const [name, value, key] of [
			["CURSOR_SERVICE_ACCOUNT_KEY", "from-service-account", "from-service-account"],
			["CURSOR_API_KEY_FILE", keyFile, "from-file"],
			["CURSOR_API_KEY", "from-cursor", "from-cursor"],
			["GROK_BUILD_API_KEY", "from-grok", "from-grok"],
		] as const) {
			vi.stubEnv(name, value);
			await Cursor.me();
			expect(accountKeys.at(-1)).toBe(`Bearer ${key}`);
			expect(environmentKeyName()).toBe(name);
		}
	});
});
