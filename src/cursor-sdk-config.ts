import { readFileSync, statSync } from "node:fs";
import { readTrimmedEnv } from "./utils.js";

/** The SDK reads this file when `CURSOR_API_KEY_FILE` is not set. */
const DEFAULT_KEY_FILE = "/run/cursor/secrets/CURSOR_API_KEY";

function hasKey(filePath: string): boolean {
	try {
		return statSync(filePath).isFile() && readFileSync(filePath, "utf8").trim() !== "";
	} catch {
		return false;
	}
}

/**
 * Names the key from outside the adapter that the SDK uses instead of the stored login. The
 * SDK selects the key itself, but it does not say which one it took. So this repeats its
 * order, only to tell the user about the key.
 */
export function environmentKeyName(): string | undefined {
	for (const name of ["GROK_BUILD_API_KEY", "CURSOR_API_KEY"]) {
		if (readTrimmedEnv(name)) {
			return name;
		}
	}
	const keyFile = readTrimmedEnv("CURSOR_API_KEY_FILE");
	if (hasKey(keyFile ?? DEFAULT_KEY_FILE)) {
		return keyFile ? "CURSOR_API_KEY_FILE" : DEFAULT_KEY_FILE;
	}
	return readTrimmedEnv("CURSOR_SERVICE_ACCOUNT_KEY") ? "CURSOR_SERVICE_ACCOUNT_KEY" : undefined;
}
