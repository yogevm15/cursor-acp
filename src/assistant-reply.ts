import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";

interface ReplyStep {
	messageId: string;
	text: string;
}

/** Text of a reply part with the `messageId` of each step that streamed it, oldest first. */
export interface ReplyText {
	text: string;
	messageIds: string[];
}

/**
 * Gives each step of an assistant reply its own ACP `messageId` and keeps the text for the
 * session history. A step ends at a tool call, at a message sent into the running turn, at
 * a new Cursor run, and when a thought follows text. JetBrains Air joins all chunks that
 * have one `messageId` into one message, also across tool calls, so a reply with only one
 * ID shows all of its text above its tool calls.
 */
export class AssistantReply {
	private stepId = randomUUID();
	private stepHasText = false;
	private steps: ReplyStep[] = [];

	/** The next text or thought chunk starts a new message. */
	endStep(): void {
		this.stepId = randomUUID();
		this.stepHasText = false;
	}

	/** Returns the `messageId` of a text chunk and keeps the text. */
	text(text: string): string {
		if (!this.stepHasText) {
			this.steps.push({ messageId: this.stepId, text: "" });
			this.stepHasText = true;
		}
		this.steps[this.steps.length - 1]!.text += text;
		return this.stepId;
	}

	/** Returns the `messageId` of a thought chunk. */
	thought(): string {
		if (this.stepHasText) {
			this.endStep();
		}
		return this.stepId;
	}

	/**
	 * Ends the current step and returns the text kept since the last call, with a blank line
	 * between steps. Returns `undefined` when no text was streamed.
	 */
	take(): ReplyText | undefined {
		const steps = this.steps;
		this.steps = [];
		this.endStep();
		if (steps.length === 0) {
			return undefined;
		}
		return {
			text: steps
				.map((step) => step.text.trim())
				.filter((text) => text.length > 0)
				.join("\n\n"),
			messageIds: steps.map((step) => step.messageId),
		};
	}
}

/** Puts the ACP `messageId` of the current reply step on a text or thought chunk. */
export function withReplyMessageId(
	notification: SessionNotification,
	reply: AssistantReply,
): SessionNotification {
	const update = notification.update;
	if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
		return {
			...notification,
			update: { ...update, messageId: reply.text(update.content.text) },
		};
	}
	if (update.sessionUpdate === "agent_thought_chunk") {
		return { ...notification, update: { ...update, messageId: reply.thought() } };
	}
	return notification;
}
