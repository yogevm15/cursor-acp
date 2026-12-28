import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk/unstable";
import { AssistantReply, type ReplyText } from "./assistant-reply.js";
import {
	parseLeadingSlashCommand,
	promptToCursorImages,
	promptToCursorText,
} from "./prompt-conversion.js";
import type { PromptTurn, SessionState, SteeredMessage, UserMessage } from "./session-state.js";
import { recordAssistantMessage, recordUserMessage } from "./session-storage.js";
import {
	isBuiltInSlashCommand,
	resolveCustomSlashCommandPrompt,
	resolveSkillSlashCommandPrompt,
} from "./slash-commands.js";
import { type Logger, waitWithin } from "./utils.js";

/** The SDK settles steer calls when its run ends; this only limits a wait that does not end. */
const STEER_SETTLE_TIMEOUT_MS = 5_000;
/** How long the adapter waits for cancelled runs to end before the process exits. */
const SHUTDOWN_TIMEOUT_MS = 3_000;

export function toUserMessage(request: PromptRequest): UserMessage {
	const text = promptToCursorText(request);
	return { text, historyText: text, images: promptToCursorImages(request) };
}

/** Creates a turn. `settle` gives it the result that `turn.done` resolves to. */
export function createPromptTurn(): {
	turn: PromptTurn;
	settle: (result: Promise<PromptResponse>) => void;
} {
	let settle!: (result: Promise<PromptResponse>) => void;
	const done = new Promise<PromptResponse>((resolve) => {
		settle = resolve;
	});
	void done.catch(() => undefined);
	let startHistory!: () => void;
	const historyStarted = new Promise<void>((resolve) => {
		startHistory = resolve;
	});
	const cancellation = new AbortController();
	const turn: PromptTurn = {
		reply: new AssistantReply(),
		steered: [],
		closed: false,
		signal: cancellation.signal,
		cancel: () => cancellation.abort(),
		toolsRan: false,
		historyWrites: historyStarted,
		startHistory,
		done,
	};
	return { turn, settle };
}

/** The running turn, when a message sent now can still join it. */
export function steerableTurn(session: SessionState): PromptTurn | undefined {
	const turn = session.activeTurn;
	return turn && !turn.closed && !turn.signal.aborted ? turn : undefined;
}

/**
 * The message to send into a running turn, with a custom command or skill expanded.
 * `undefined` for an adapter command such as `/model`, which needs an idle session.
 */
function steerableMessage(session: SessionState, message: UserMessage): UserMessage | undefined {
	const slash = parseLeadingSlashCommand(message.text);
	if (!slash.hasSlash) {
		return message;
	}
	if (isBuiltInSlashCommand(slash.command)) {
		return undefined;
	}
	return expandSlashCommand(session, message);
}

export function expandSlashCommand(session: SessionState, message: UserMessage): UserMessage {
	const slash = parseLeadingSlashCommand(message.text);
	if (!slash.hasSlash) {
		return message;
	}
	const expanded =
		resolveCustomSlashCommandPrompt(slash.command, slash.args, session.customSlashCommands) ??
		resolveSkillSlashCommandPrompt(slash.command, slash.args, session.customSkills);
	return expanded ? { ...message, text: expanded } : message;
}

/**
 * Sends a message into the running turn and returns the turn, or `undefined` when the
 * message cannot join one. The SDK delivers it into the running Cursor run at the next
 * model step; when it cannot, the message gets a run of its own before the turn ends. The
 * reply so far and the message go to the history in the order shown.
 */
export function steerRunningTurn(
	session: SessionState,
	userMessage: UserMessage,
	logger: Logger,
): PromptTurn | undefined {
	const turn = steerableTurn(session);
	const message = turn && steerableMessage(session, userMessage);
	if (!turn || !message) {
		return undefined;
	}

	const replyPart = turn.reply.take();
	// A message must not overtake an earlier one that waits for a run of its own.
	const mustWait = message.images?.length || turn.steered.some(({ state }) => state === "run");
	const steer = mustWait ? undefined : session.activeRun?.steer;
	const entry: SteeredMessage = { message, state: steer ? "pending" : "run" };
	turn.steered.push(entry);
	if (steer) {
		entry.settled = steer(message.text).then(
			(outcome) => {
				if (entry.state === "pending") {
					entry.state = outcome === "complete_delivered" ? "delivered" : "run";
				}
			},
			(error: unknown) => {
				logger.warn?.(
					"[cursor-acp] Steering failed; the message gets a run of its own",
					error,
				);
				if (entry.state === "pending") {
					entry.state = "run";
				}
			},
		);
	}

	queueHistory(
		turn,
		async () => {
			await recordReplyPart(session, replyPart);
			await recordUserText(session, message);
		},
		logger,
	);
	return turn;
}

/**
 * Waits for the steer calls of a run that has ended. The SDK settles them when its run
 * ends; one that has no outcome after the wait gets a run of its own.
 */
export async function settlePendingSteers(turn: PromptTurn): Promise<void> {
	const pending = turn.steered.filter((entry) => entry.state === "pending");
	if (pending.length === 0) {
		return;
	}
	await waitWithin(
		Promise.all(pending.map(async (entry) => await entry.settled)),
		STEER_SETTLE_TIMEOUT_MS,
	).catch(() => undefined);
	for (const entry of pending) {
		if (entry.state === "pending") {
			entry.state = "run";
		}
	}
}

/**
 * Gives a run of their own to the messages that Cursor took but then lost, from the index
 * `start` on. Returns whether there were any.
 */
export function requeueLostSteers(turn: PromptTurn, start: number): boolean {
	const lost = turn.steered.slice(start).filter(({ state }) => state === "delivered");
	for (const entry of lost) {
		entry.state = "run";
	}
	return lost.length > 0;
}

/** Takes the steered messages that need a run of their own, joined into one message. */
export function takeFollowUp(turn: PromptTurn): UserMessage | undefined {
	const entries = turn.steered.filter((entry) => entry.state === "run");
	if (entries.length === 0) {
		return undefined;
	}
	for (const entry of entries) {
		entry.state = "taken";
	}
	const images = entries.flatMap((entry) => entry.message.images ?? []);
	return {
		text: entries.map((entry) => entry.message.text).join("\n\n"),
		historyText: entries.map((entry) => entry.message.historyText).join("\n\n"),
		...(images.length > 0 ? { images } : {}),
	};
}

/** Saves a later part of the turn. The turn goes on when that fails. */
export function queueHistory(turn: PromptTurn, write: () => Promise<void>, logger: Logger): void {
	turn.historyWrites = turn.historyWrites.then(write).catch((error: unknown) => {
		logger.error("[cursor-acp] Unable to save the session history", error);
	});
}

export async function recordUserText(session: SessionState, message: UserMessage): Promise<void> {
	if (!session.deleted) {
		await recordUserMessage(session.cwd, session.sessionId, message.historyText);
	}
}

export async function recordReplyPart(
	session: SessionState,
	part: ReplyText | undefined,
): Promise<void> {
	if (part?.text && !session.deleted) {
		await recordAssistantMessage(session.cwd, session.sessionId, part.text, part.messageIds);
	}
}

/** Cancels the turn and its Cursor run, and the prompts that wait for the turn to end. */
export function cancelTurn(session: SessionState): void {
	session.cancelGeneration += 1;
	session.activeTurn?.cancel();
	session.activeRun?.cancel();
}

/** Cancels the turn of a session and waits a short time for it to end. */
export async function stopTurn(session: SessionState): Promise<void> {
	const turn = session.activeTurn;
	if (!turn) {
		return;
	}
	cancelTurn(session);
	await waitWithin(turn.done, SHUTDOWN_TIMEOUT_MS).catch(() => undefined);
}
