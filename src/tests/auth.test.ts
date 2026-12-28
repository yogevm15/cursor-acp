import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CursorAuth, parseAuthStatus } from "../auth.js";

const sdkMocks = vi.hoisted(() => ({
	login: vi.fn(),
	logout: vi.fn(),
	status: vi.fn(),
	me: vi.fn(),
}));

vi.mock("@cursor/sdk", () => ({
	Cursor: {
		auth: { login: sdkMocks.login, logout: sdkMocks.logout, status: sdkMocks.status },
		me: sdkMocks.me,
	},
}));

const originalApiKey = process.env.CURSOR_API_KEY;

beforeEach(() => {
	vi.clearAllMocks();
	delete process.env.CURSOR_API_KEY;
	sdkMocks.status.mockResolvedValue({ status: "logged-out" });
});

afterEach(() => {
	if (originalApiKey === undefined) delete process.env.CURSOR_API_KEY;
	else process.env.CURSOR_API_KEY = originalApiKey;
});

describe("parseAuthStatus", () => {
	it("parses logged in output", () => {
		const parsed = parseAuthStatus("✓ Logged in as user@example.com");
		expect(parsed.loggedIn).toBe(true);
		expect((parsed as { loggedIn: true; account: string }).account).toBe("user@example.com");
	});

	it("parses not logged in output", () => {
		const parsed = parseAuthStatus("Not logged in");
		expect(parsed.loggedIn).toBe(false);
	});

	it("handles ansi and spinner output", () => {
		const parsed = parseAuthStatus(
			"\u001b[2K\u001b[GChecking...\n\u001b[2K\n✓ Logged in as me@site.com\n",
		);
		expect(parsed.loggedIn).toBe(true);
		expect((parsed as { loggedIn: true; account: string }).account).toBe("me@site.com");
	});
});

describe("CursorAuth", () => {
	it("uses persisted SDK login status", async () => {
		sdkMocks.status.mockResolvedValue({ status: "logged-in", email: "user@example.com" });

		await expect(new CursorAuth().status()).resolves.toMatchObject({
			loggedIn: true,
			account: "user@example.com",
		});
	});

	it("logs in through the SDK without exposing the minted key", async () => {
		sdkMocks.login.mockResolvedValue({
			apiKey: "secret-key",
			email: "user@example.com",
			apiKeyExpiresAtMs: Date.now() + 1_000,
		});

		const result = await new CursorAuth().login();

		expect(sdkMocks.login).toHaveBeenCalledWith({ apiKeyName: "cursor-acp" });
		expect(result.stdout).toContain("user@example.com");
		expect(result.stdout).not.toContain("secret-key");
	});

	it("passes the abort signal to the browser login", async () => {
		sdkMocks.login.mockResolvedValue({});
		const { signal } = new AbortController();

		await new CursorAuth().login({ signal });

		expect(sdkMocks.login).toHaveBeenCalledWith({ apiKeyName: "cursor-acp", signal });
	});

	it.each([401, 403])("does not start a login when CURSOR_API_KEY gets a %i", async (status) => {
		process.env.CURSOR_API_KEY = "bad-key";
		sdkMocks.me.mockRejectedValue(Object.assign(new Error("Invalid key"), { status }));

		await expect(new CursorAuth().ensureLoggedIn()).resolves.toEqual({
			loggedIn: false,
			raw: "Invalid key",
		});
		expect(sdkMocks.login).not.toHaveBeenCalled();
	});

	it("does not take an outage for a rejected CURSOR_API_KEY", async () => {
		process.env.CURSOR_API_KEY = "good-key";
		sdkMocks.me.mockRejectedValue(
			Object.assign(new Error("Network request failed"), { status: 503 }),
		);

		await expect(new CursorAuth().ensureLoggedIn()).rejects.toThrow("Network request failed");
		expect(sdkMocks.login).not.toHaveBeenCalled();
	});

	describe("with a stored login", () => {
		const rejected = Object.assign(new Error("Invalid key"), { status: 401 });

		beforeEach(() => {
			sdkMocks.status.mockResolvedValue({ status: "logged-in", email: "user@example.com" });
			sdkMocks.login.mockResolvedValue({ email: "user@example.com" });
		});

		it("starts a login when Cursor rejects the key", async () => {
			sdkMocks.me.mockRejectedValue(rejected);

			await expect(new CursorAuth().ensureLoggedIn()).resolves.toMatchObject({
				loggedIn: true,
			});
			expect(sdkMocks.login).toHaveBeenCalledOnce();
		});

		it("does not take an outage for a rejected key", async () => {
			sdkMocks.me.mockRejectedValue(Object.assign(new Error("Unavailable"), { status: 503 }));

			await expect(new CursorAuth().status({ verify: true })).resolves.toMatchObject({
				loggedIn: true,
			});
			await new CursorAuth().ensureLoggedIn();
			expect(sdkMocks.login).not.toHaveBeenCalled();
		});

		it("stops the check with the signal", async () => {
			sdkMocks.me.mockReturnValue(new Promise(() => {}));

			await expect(
				new CursorAuth().status({ verify: true, signal: AbortSignal.abort() }),
			).resolves.toMatchObject({ loggedIn: true });
		});

		it("asks Cursor only when the caller wants to verify the key", async () => {
			await new CursorAuth().status();
			expect(sdkMocks.me).not.toHaveBeenCalled();
		});
	});
});
