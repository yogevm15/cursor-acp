import { readTrimmedEnv } from "./utils.js";

export const ADAPTER_NAME = "cursor-acp";

export const ADVERTISED_MODE_IDS = ["auto-review", "yolo", "ask", "plan"] as const;

export const LEGACY_MODE_ALIASES = {
	default: "auto-review",
	acceptEdits: "auto-review",
	agent: "auto-review",
	autoReview: "auto-review",
} as const;

type AdvertisedModeId = (typeof ADVERTISED_MODE_IDS)[number];
export type SessionModeId = "default" | AdvertisedModeId;

export const DEFAULT_MODE_ID: SessionModeId = "auto-review";

export function getEnvDefaultMode(): SessionModeId | undefined {
	return normalizeModeId(readTrimmedEnv("CURSOR_ACP_DEFAULT_MODE") ?? "") ?? undefined;
}

export function getEnvDefaultModel(): string | undefined {
	return readTrimmedEnv("CURSOR_ACP_DEFAULT_MODEL");
}

export function getEnvDefaultThinking(): string | undefined {
	return readTrimmedEnv("CURSOR_ACP_DEFAULT_THINKING");
}

export function getEnvDefaultContext(): string | undefined {
	return readTrimmedEnv("CURSOR_ACP_DEFAULT_CONTEXT");
}

/** A prompt sent during a running turn steers that turn unless `CURSOR_ACP_STEERING` is off. */
export function isSteeringEnabled(): boolean {
	const raw = readTrimmedEnv("CURSOR_ACP_STEERING")?.toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

export function normalizeModeId(value: string): SessionModeId | null {
	if (ADVERTISED_MODE_IDS.includes(value as AdvertisedModeId)) {
		return value as AdvertisedModeId;
	}

	if (Object.hasOwn(LEGACY_MODE_ALIASES, value)) {
		return LEGACY_MODE_ALIASES[value as keyof typeof LEGACY_MODE_ALIASES];
	}

	return null;
}

/** Human-readable label for slash commands and UI `name` fields (ids stay lowercase). */
export function modeDisplayName(modeId: SessionModeId): string {
	switch (modeId) {
		case "default":
			return "Default (Auto-review)";
		case "auto-review":
			return "Auto-review";
		case "yolo":
			return "Yolo";
		case "ask":
			return "Ask";
		case "plan":
			return "Plan";
	}
}

export function availableModes(currentModeId: SessionModeId) {
	return {
		currentModeId,
		availableModes: [
			{
				id: "auto-review",
				name: "Auto-review",
				description:
					"Cursor Smart Auto Review runs the tool calls that it approves and asks you about the rest",
			},
			{
				id: "yolo",
				name: "Yolo",
				description: "Run local tool calls without Auto Review",
			},
			{
				id: "ask",
				name: "Ask",
				description: "Q&A mode with no edits or command execution",
			},
			{
				id: "plan",
				name: "Plan",
				description: "Read-only planning mode",
			},
		],
	};
}
