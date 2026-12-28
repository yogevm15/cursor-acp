import { readTrimmedEnv } from "./utils.js";

export const DEFAULT_CURSOR_AGENT_COMMAND = "cursor-agent";

export function getDefaultCursorAgentCommand(): string {
	return (
		readTrimmedEnv("CURSOR_ACP_AGENT_COMMAND") ??
		readTrimmedEnv("CURSOR_AGENT_COMMAND") ??
		DEFAULT_CURSOR_AGENT_COMMAND
	);
}
