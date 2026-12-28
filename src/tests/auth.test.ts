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

const KEY_VARIABLES = [
	"GROK_BUILD_API_KEY",
	"CURSOR_API_KEY",
	"CURSOR_API_KEY_FILE",
	"CURSOR_SERVICE_ACCOUNT_KEY",
];

function sdkError(message: string, fields: { status?: number; code?: string }) {
	return Object.assign(new Error(message), fields);
}

beforeEach(() => {
	vi.clearAllMocks();
	for (const name of KEY_VARIABLES) {
		vi.stubEnv(name, "");
	}
	sdkMocks.status.mockResolvedValue({ status: "logged-out" });
	sdkMocks.me.mockRejectedValue(sdkError("No API key", { code: "unauthenticated" }));
});

afterEach(() => {
	vi.unstubAllEnvs();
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

	it("is not logged in without a stored login and without a key", async () => {
		await expect(new CursorAuth().status()).resolves.toEqual({
			loggedIn: false,
			raw: "Not logged in",
		});
	});

	it("uses the identity of the machine when the SDK has one", async () => {
		sdkMocks.me.mockResolvedValue({ apiKeyName: "build-pod" });

		await expect(new CursorAuth().ensureLoggedIn()).resolves.toMatchObject({
			loggedIn: true,
			account: "build-pod",
		});
		expect(sdkMocks.login).not.toHaveBeenCalled();
	});

	it("starts a login when Cursor refuses the identity of the machine", async () => {
		sdkMocks.me.mockRejectedValue(
			Object.assign(new Error("Pod OIDC token mint failed (HTTP 403)"), {
				status: 403,
				endpoint: "/v1/tokens/oidc",
			}),
		);
		sdkMocks.login.mockResolvedValue({ email: "user@example.com" });

		await new CursorAuth().ensureLoggedIn();

		expect(sdkMocks.login).toHaveBeenCalledOnce();
	});

	it("accepts an identity that has no access to the account data", async () => {
		sdkMocks.me.mockRejectedValue(
			Object.assign(new Error("Missing scope"), { status: 403, endpoint: "GET /v1/me" }),
		);

		await expect(new CursorAuth().status()).resolves.toMatchObject({
			loggedIn: true,
			account: "the identity of this machine",
		});
	});

	it.each(["GROK_BUILD_API_KEY", "CURSOR_API_KEY", "CURSOR_SERVICE_ACCOUNT_KEY"])(
		"uses the key from %s instead of the stored login",
		async (name) => {
			vi.stubEnv(name, "secret-key");
			sdkMocks.status.mockResolvedValue({ status: "logged-in", email: "stored@example.com" });
			sdkMocks.me.mockResolvedValue({ apiKeyName: "ci", userEmail: "key@example.com" });
			const auth = new CursorAuth();

			await expect(auth.status()).resolves.toEqual({
				loggedIn: true,
				account: "key@example.com",
				raw: `Authenticated with ${name}`,
			});
			const { stderr } = await auth.logout();
			expect(stderr).toContain(`${name} has priority`);
			expect(stderr).not.toContain("secret-key");
		},
	);

	it("does not start a login when Cursor rejects the key of the environment", async () => {
		vi.stubEnv("GROK_BUILD_API_KEY", "bad-key");
		sdkMocks.me.mockRejectedValue(sdkError("Invalid key", { status: 401 }));

		await expect(new CursorAuth().ensureLoggedIn()).resolves.toEqual({
			loggedIn: false,
			raw: "Invalid key",
			rejectedKey: "GROK_BUILD_API_KEY",
		});
		expect(sdkMocks.login).not.toHaveBeenCalled();
	});

	it("accepts a key that has no access to the account data", async () => {
		vi.stubEnv("CURSOR_API_KEY", "local-only-key");
		sdkMocks.me.mockRejectedValue(sdkError("Missing scope", { status: 403 }));

		await expect(new CursorAuth().status()).resolves.toEqual({
			loggedIn: true,
			account: "CURSOR_API_KEY",
			raw: "Authenticated with CURSOR_API_KEY",
		});
	});

	it("warns that a login does not replace the key of the environment", async () => {
		vi.stubEnv("CURSOR_API_KEY", "key");
		sdkMocks.login.mockResolvedValue({ email: "user@example.com" });

		const { stderr } = await new CursorAuth().login();

		expect(stderr).toContain("CURSOR_API_KEY has priority");
	});

	it("does not take an outage for a rejected CURSOR_API_KEY", async () => {
		vi.stubEnv("CURSOR_API_KEY", "good-key");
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

		it("starts a login when the SDK cannot use the stored key", async () => {
			sdkMocks.me.mockRejectedValue(sdkError("No API key", { code: "unauthenticated" }));

			await new CursorAuth().ensureLoggedIn();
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
