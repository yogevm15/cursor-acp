import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import type { CursorStreamEvent } from "./cursor-runner.js";
import type { SessionNotifier } from "./session-notifier.js";
import type { PromptTurn, SessionState } from "./session-state.js";
import type { Logger } from "./utils.js";

type CompactionStatus = Extract<
	SessionNotification["update"],
	{ sessionUpdate: "compaction_update" }
>["status"];

function supportsCompaction(notifier: SessionNotifier): boolean {
	return notifier.clientCapabilities?.session?.compaction != null;
}

/** Reports a `summary` or `summary_text` event. Clients without compaction get notices. */
export async function reportCompactionEvent(
	notifier: SessionNotifier,
	session: SessionState,
	event: CursorStreamEvent,
): Promise<void> {
	const supported = supportsCompaction(notifier);
	if (event.type === "summary_text" && typeof event.text === "string" && event.text) {
		if (!supported) {
			return;
		}
		session.activeCompactionId ??= randomUUID();
		await notifier.sendNow(session, {
			sessionUpdate: "compaction_summary_chunk",
			compactionId: session.activeCompactionId,
			content: { type: "text", text: event.text },
		});
		return;
	}
	if (event.type !== "summary" || typeof event.status !== "string") {
		return;
	}

	if (event.status === "running") {
		if (session.activeCompactionId) {
			return;
		}
		const compactionId = randomUUID();
		session.activeCompactionId = compactionId;
		if (supported) {
			await sendCompactionUpdate(notifier, session, compactionId, "in_progress");
		} else {
			await notifier.sendNotice(session, "info", "Compacting conversation");
		}
		return;
	}

	const compactionId = session.activeCompactionId ?? randomUUID();
	session.activeCompactionId = undefined;
	if (event.status === "completed") {
		if (supported) {
			await sendCompactionUpdate(notifier, session, compactionId, "completed");
		} else {
			await notifier.sendNotice(
				session,
				"info",
				event.fallback ? "Conversation trimmed" : "Conversation compacted",
			);
		}
		return;
	}

	if (event.status === "error") {
		if (supported) {
			await sendCompactionUpdate(
				notifier,
				session,
				compactionId,
				"failed",
				"Conversation summarization failed",
			);
		} else {
			await notifier.sendNotice(session, "warning", "Conversation compaction failed");
		}
	}
}

/** Ends a compaction whose run has ended without a final `summary` event. */
export async function finishUnclosedCompaction(
	notifier: SessionNotifier,
	session: SessionState,
	turn: PromptTurn,
	logger: Logger,
): Promise<void> {
	const compactionId = session.activeCompactionId;
	if (!compactionId) {
		return;
	}
	session.activeCompactionId = undefined;
	if (!supportsCompaction(notifier)) {
		return;
	}
	try {
		await sendCompactionUpdate(
			notifier,
			session,
			compactionId,
			turn.signal.aborted ? "cancelled" : "failed",
		);
	} catch (error) {
		logger.warn?.("[cursor-acp] Unable to finish compaction update", error);
	}
}

async function sendCompactionUpdate(
	notifier: SessionNotifier,
	session: SessionState,
	compactionId: string,
	status: CompactionStatus,
	error?: string,
): Promise<void> {
	await notifier.sendNow(session, {
		sessionUpdate: "compaction_update",
		compactionId,
		status,
		...(error ? { error } : {}),
	});
}
