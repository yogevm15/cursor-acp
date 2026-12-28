import { setTimeout as sleep } from "node:timers/promises";
import type { ChatCost, CursorRunner } from "./cursor-runner.js";
import type { SessionNotifier } from "./session-notifier.js";
import type { SessionState } from "./session-state.js";
import type { Logger } from "./utils.js";

/** Reads what the backend chats of a session cost and reports their sum to the client. */
export class SessionCostReader {
	constructor(
		private readonly runner: CursorRunner,
		private readonly notifier: SessionNotifier,
		private readonly isOpen: (session: SessionState) => boolean,
		private readonly logger: Logger,
	) {}

	/** Reads the session cost after each delay and sends `usage_update` when it changes. */
	schedule(session: SessionState, delaysMs: readonly number[]): void {
		if (!this.runner.getChatCost || session.costChatIds.size === 0) {
			return;
		}
		session.costRefreshAbort?.abort();
		const abort = new AbortController();
		session.costRefreshAbort = abort;
		const previous = session.costRefresh ?? Promise.resolve();
		session.costRefresh = previous.then(async () => {
			for (const delayMs of delaysMs) {
				if (abort.signal.aborted || !this.isOpen(session)) {
					return;
				}
				if (delayMs > 0) {
					try {
						await sleep(delayMs, undefined, { ref: false, signal: abort.signal });
					} catch {
						return;
					}
				}
				if (abort.signal.aborted || !this.isOpen(session)) {
					return;
				}
				try {
					await this.refresh(session);
				} catch (error: unknown) {
					this.logger.warn?.("[cursor-acp] Unable to read the session cost", error);
				}
			}
		});
	}

	/** Drops the reads that still wait for their delay. */
	stop(session: SessionState): void {
		session.costRefreshAbort?.abort();
		session.costRefreshAbort = undefined;
	}

	private async refresh(session: SessionState): Promise<void> {
		for (const chatId of session.costChatIds) {
			// Only the current chat gets new usage; retry earlier chats if cost had not landed yet.
			if (chatId !== session.backendSessionId && session.chatCosts.has(chatId)) {
				continue;
			}
			try {
				const cost = await this.runner.getChatCost!(chatId);
				if (cost) {
					session.chatCosts.set(chatId, cost);
				}
			} catch (error) {
				this.logger.warn?.(`[cursor-acp] Unable to read the cost of ${chatId}`, error);
			}
		}

		let total: ChatCost | undefined;
		for (const cost of session.chatCosts.values()) {
			total = {
				chargedCents: (total?.chargedCents ?? 0) + cost.chargedCents,
				rawCostCents: (total?.rawCostCents ?? 0) + cost.rawCostCents,
			};
		}
		if (
			!total ||
			(total.chargedCents === session.cost?.chargedCents &&
				total.rawCostCents === session.cost?.rawCostCents)
		) {
			return;
		}
		session.cost = total;
		await this.notifier.sendUsage(session);
	}
}
