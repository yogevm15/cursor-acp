import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { addTokenCounts, type MeasuredUsage, toAcpUsage } from "./context-usage.js";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import { contextWindowTokens } from "./model-id.js";
import { buildConfigOptions } from "./session-config-options.js";
import type { SessionState } from "./session-state.js";
import type { Logger } from "./utils.js";

type SessionUpdate = SessionNotification["update"];

/**
 * Sends session updates to the client. Updates of a session that the client does not know
 * yet wait in the queue of the session until its response is out.
 */
export class SessionNotifier {
	/** From `initialize`. */
	clientCapabilities?: ClientCapabilities;

	constructor(
		private readonly client: CursorAcpClient,
		private readonly isOpen: (session: SessionState) => boolean,
		private readonly logger: Logger,
	) {}

	/** Sends an update of a running turn, without the queue. */
	async sendNow(session: SessionState, update: SessionUpdate): Promise<void> {
		await this.client.sessionUpdate({ sessionId: session.sessionId, update });
	}

	/** Runs the last step of a session request; queued notifications follow its response. */
	async deferUntilResponse<T>(session: SessionState, work: () => Promise<T>): Promise<T> {
		try {
			return await work();
		} finally {
			session.notificationsReady = true;
			setTimeout(() => {
				void this.flush(session).catch((error: unknown) => {
					this.logger.warn?.("[cursor-acp] Unable to flush queued notifications", error);
				});
			}, 0);
		}
	}

	/** Sends an update after the ones that still wait in the queue. */
	async send(session: SessionState, update: SessionUpdate): Promise<void> {
		session.pendingNotifications.push({ sessionId: session.sessionId, update });
		await this.flush(session);
	}

	/** Starts to send the whole queue at once, so a later update cannot overtake a part of it. */
	async flush(session: SessionState): Promise<void> {
		if (!this.isOpen(session) || !session.notificationsReady) {
			return;
		}
		await Promise.all(
			session.pendingNotifications
				.splice(0)
				.map(async (notification) => await this.client.sessionUpdate(notification)),
		);
	}

	async sendNotice(
		session: SessionState,
		severity: Extract<SessionUpdate, { sessionUpdate: "notice" }>["severity"],
		title: string,
		description?: string,
	): Promise<void> {
		if (this.clientCapabilities?.session?.notices == null) {
			return;
		}

		try {
			await this.send(session, {
				sessionUpdate: "notice",
				severity,
				title,
				...(description ? { description } : {}),
			});
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to send notice", title, error);
		}
	}

	async sendConfigOptions(session: SessionState): Promise<void> {
		await this.send(session, {
			sessionUpdate: "config_option_update",
			configOptions: buildConfigOptions(session, this.clientCapabilities),
		});
	}

	/** Clients show the mode from the session modes or from the config options. */
	async sendMode(session: SessionState): Promise<void> {
		await this.send(session, {
			sessionUpdate: "current_mode_update",
			currentModeId: session.modeId,
		});
		await this.sendConfigOptions(session);
	}

	/** Counts newly measured tokens and reports them. The same tokens must not come twice. */
	async sendMeasuredUsage(
		session: SessionState,
		{ counts, model }: MeasuredUsage,
	): Promise<void> {
		session.tokensUsed = addTokenCounts(session.tokensUsed, counts);
		if (this.clientCapabilities?.session?.tokenUsage != null) {
			await this.send(session, {
				sessionUpdate: "token_usage",
				usage: toAcpUsage(counts),
				...(model ? { model } : {}),
			});
		}
		await this.sendUsage(session);
	}

	/**
	 * Sends `usage_update` when the context usage, the used tokens, or the session cost is
	 * known. A `size` of 0 means that the window size is unknown; it is sent only to carry the
	 * other values.
	 */
	async sendUsage(session: SessionState): Promise<void> {
		const windowSize = contextWindowTokens(session.contextValue);
		const contextKnown = windowSize !== undefined && session.contextTokensUsed !== undefined;
		if (!contextKnown && !session.cost && !session.tokensUsed) {
			return;
		}
		const size = contextKnown ? windowSize : 0;
		const used = session.contextTokensUsed ?? 0;
		await this.send(session, {
			sessionUpdate: "usage_update",
			used: contextKnown ? Math.min(used, size) : used,
			size,
			...(session.tokensUsed ? { cumulativeUsage: toAcpUsage(session.tokensUsed) } : {}),
			...(session.cost
				? {
						cost: {
							amount: session.cost.chargedCents / 100,
							currency: "USD",
							_meta: { rawCostUsd: session.cost.rawCostCents / 100 },
						},
					}
				: {}),
		});
	}
}
