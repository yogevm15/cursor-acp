import { Cursor } from "@cursor/sdk";
import { environmentKeyName } from "./cursor-sdk-config.js";
import { errorMessage, isObject, stripAnsi, waitWithin } from "./utils.js";

/** After this time without an answer, the stored login counts as valid. */
const KEY_CHECK_TIMEOUT_MS = 5_000;
/** The `endpoint` in the errors of `Cursor.me()` when the SDK has a key. */
const ACCOUNT_ENDPOINT = "GET /v1/me";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type ParsedAuthStatus =
	| { loggedIn: true; account: string; raw: string }
	| {
			loggedIn: false;
			raw: string;
			/** Names the environment key that Cursor rejected; a login cannot replace it. */
			rejectedKey?: string;
	  };

export function parseAuthStatus(output: string): ParsedAuthStatus {
	const clean = stripAnsi(output);
	const account = /Logged in as\s+([^\r\n]+)/i.exec(clean)?.[1];
	return account
		? { loggedIn: true, account: account.trim(), raw: clean }
		: { loggedIn: false, raw: clean };
}

export interface AuthStatusOptions {
	/**
	 * Also ask Cursor whether it still accepts the stored login. Without this, only the local
	 * file is read, which does not show that the key was revoked.
	 */
	verify?: boolean;
	/** Stops the wait for the answer of Cursor. */
	signal?: AbortSignal;
}

export interface CursorAuthClient {
	/** Rejects when the status cannot be read, for example without a network. */
	status(options?: AuthStatusOptions): Promise<ParsedAuthStatus>;
	/** `signal` stops the wait for the browser login. */
	login(options?: { signal?: AbortSignal }): Promise<CommandResult>;
	logout(): Promise<CommandResult>;
	ensureLoggedIn(): Promise<ParsedAuthStatus>;
}

/**
 * An outage or a rate limit says nothing about the key. Neither does a 403: a key that may
 * only run local agents has no access to the account data.
 */
function isRejectedKey(error: unknown): boolean {
	return isObject(error) && (error.status === 401 || error.code === "unauthenticated");
}

async function isStoredLoginRejected(signal: AbortSignal | undefined): Promise<boolean> {
	try {
		await waitWithin(Cursor.me(), KEY_CHECK_TIMEOUT_MS, signal);
		return false;
	} catch (error) {
		return isRejectedKey(error);
	}
}

/** The status of the key that the SDK uses when it does not use the stored login. */
async function keyStatus(keyName: string | undefined): Promise<ParsedAuthStatus> {
	const name = keyName ?? "the identity of this machine";
	const raw = `Authenticated with ${name}`;
	try {
		const user = await Cursor.me();
		return { loggedIn: true, account: user.userEmail ?? user.apiKeyName, raw };
	} catch (error) {
		if (isRejectedKey(error)) {
			return keyName
				? { loggedIn: false, raw: errorMessage(error), rejectedKey: keyName }
				: { loggedIn: false, raw: "Not logged in" };
		}
		if (!isObject(error) || error.status !== 403) {
			throw error;
		}
		// A machine whose identity Cursor refuses has no key, so it never gets to the account.
		return keyName || error.endpoint === ACCOUNT_ENDPOINT
			? { loggedIn: true, account: name, raw }
			: { loggedIn: false, raw: "Not logged in" };
	}
}

/** A warning when the stored login is not what the SDK uses. */
function activeKeyWarning(): string {
	const keyName = environmentKeyName();
	return keyName
		? `${keyName} has priority over the stored login and remains active until it is removed`
		: "";
}

export class CursorAuth implements CursorAuthClient {
	async status(options?: AuthStatusOptions): Promise<ParsedAuthStatus> {
		const keyName = environmentKeyName();
		const stored = keyName ? undefined : await Cursor.auth.status();
		if (stored?.status !== "logged-in") {
			// Without any key, the SDK rejects this without a request.
			return await keyStatus(keyName);
		}
		if (options?.verify && (await isStoredLoginRejected(options.signal))) {
			return { loggedIn: false, raw: "Cursor rejected the stored login" };
		}
		return { loggedIn: true, account: stored.email ?? "Cursor SDK", raw: "SDK login active" };
	}

	async login(options?: { signal?: AbortSignal }): Promise<CommandResult> {
		const result = await Cursor.auth.login({
			apiKeyName: "cursor-acp",
			signal: options?.signal,
		});
		return {
			code: 0,
			stdout: result.email ? `Logged in as ${result.email}` : "Cursor SDK login completed",
			stderr: activeKeyWarning(),
		};
	}

	async logout(): Promise<CommandResult> {
		await Cursor.auth.logout();
		return {
			code: 0,
			stdout: "Logged out of stored Cursor SDK credentials",
			stderr: activeKeyWarning(),
		};
	}

	async ensureLoggedIn(): Promise<ParsedAuthStatus> {
		const current = await this.status({ verify: true });
		if (current.loggedIn || current.rejectedKey) {
			return current;
		}

		await this.login();
		return await this.status();
	}
}
