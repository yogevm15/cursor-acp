import { readTrimmedEnv } from "./utils.js";

export function getCursorApiKey(): string | undefined {
	return readTrimmedEnv("CURSOR_API_KEY");
}
