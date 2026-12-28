import { Cursor } from "@cursor/sdk";
import { getCursorApiKey } from "./cursor-sdk-config.js";
import { errorMessage, isObject, stripAnsi } from "./utils.js";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type ParsedAuthStatus =
	| { loggedIn: true; account: string; raw: string }
	| { loggedIn: false; raw: string };

export function parseAuthStatus(output: string): ParsedAuthStatus {
	const clean = stripAnsi(output);
	const account = /Logged in as\s+([^\r\n]+)/i.exec(clean)?.[1];
	return account
		? { loggedIn: true, account: account.trim(), raw: clean }
		: { loggedIn: false, raw: clean };
}

export interface CursorAuthClient {
	/** Rejects when the status cannot be read, for example without a network. */
	status(): Promise<ParsedAuthStatus>;
	/** `signal` stops the wait for the browser login. */
	login(options?: { signal?: AbortSignal }): Promise<CommandResult>;
	logout(): Promise<CommandResult>;
	ensureLoggedIn(): Promise<ParsedAuthStatus>;
}

/** An outage or a rate limit says nothing about the key. */
function isRejectedKey(error: unknown): boolean {
	return isObject(error) && (error.status === 401 || error.status === 403);
}

export class CursorAuth implements CursorAuthClient {
	async status(): Promise<ParsedAuthStatus> {
		const apiKey = getCursorApiKey();
		if (apiKey) {
			try {
				const user = await Cursor.me({ apiKey });
				return {
					loggedIn: true,
					account: user.userEmail ?? user.apiKeyName,
					raw: "Authenticated with CURSOR_API_KEY",
				};
			} catch (error) {
				if (!isRejectedKey(error)) {
					throw error;
				}
				return { loggedIn: false, raw: errorMessage(error) };
			}
		}

		const status = await Cursor.auth.status();
		return status.status === "logged-in"
			? { loggedIn: true, account: status.email ?? "Cursor SDK", raw: "SDK login active" }
			: { loggedIn: false, raw: "Not logged in" };
	}

	async login(options?: { signal?: AbortSignal }): Promise<CommandResult> {
		const result = await Cursor.auth.login({
			apiKeyName: "cursor-acp",
			signal: options?.signal,
		});
		return {
			code: 0,
			stdout: result.email ? `Logged in as ${result.email}` : "Cursor SDK login completed",
			stderr: "",
		};
	}

	async logout(): Promise<CommandResult> {
		await Cursor.auth.logout();
		return {
			code: 0,
			stdout: "Logged out of stored Cursor SDK credentials",
			stderr: getCursorApiKey()
				? "CURSOR_API_KEY remains active until it is removed from the environment"
				: "",
		};
	}

	async ensureLoggedIn(): Promise<ParsedAuthStatus> {
		const current = await this.status();
		// A login cannot replace CURSOR_API_KEY, which has priority.
		if (current.loggedIn || getCursorApiKey()) {
			return current;
		}

		await this.login();
		return await this.status();
	}
}
