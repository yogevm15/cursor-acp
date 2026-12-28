import { describe, expect, it, vi } from "vitest";
import type { McpElicitationRequest, RunPromptOptions } from "../cursor-runner.js";
import { startSession, successResult, useTempConfigDir } from "./agent-test-harness.js";

useTempConfigDir();

const request: McpElicitationRequest = {
	callId: "t 1",
	serverName: "tracker",
	toolName: "list_issues",
	elicitationId: "e1",
	url: "https://tracker.example/connect",
	message: "Connect your account",
};
const neverAborted = new AbortController().signal;

type Session = Awaited<ReturnType<typeof startSession>>;
type Elicit = NonNullable<RunPromptOptions["onMcpElicitation"]>;

async function startWithBrowser(modeId?: string) {
	return await startSession({}, { modeId }, { elicitation: { url: {} } });
}

/** Runs a turn in which the MCP call `t 1` runs and an MCP server asks for `request`. */
async function elicitInTurn(
	session: Session,
	elicit = (ask: Elicit) => ask(request, neverAborted),
) {
	let answer: string | undefined;
	session.setLegacyPromptHandler(async (_prompt, { onEvent, onMcpElicitation }) => {
		await onEvent?.({
			type: "tool_call",
			subtype: "started",
			call_id: "t 1",
			tool_call: {
				mcpToolCall: {
					args: { providerIdentifier: "tracker", toolName: "list_issues", args: {} },
				},
			},
		});
		answer = await elicit(onMcpElicitation!);
		return successResult();
	});
	const { stopReason } = await session.prompt("list my issues");
	return { answer, stopReason };
}

describe("a browser step of an MCP server", () => {
	it.each(["auto-review", "yolo", "plan", "ask"])(
		"accepts in the mode %s when the user has finished the step",
		async (modeId) => {
			const session = await startWithBrowser(modeId);
			const { client, sessionId } = session;
			const requestPermission = client.requestPermission.bind(client);
			vi.spyOn(client, "requestPermission").mockImplementation(async (params) => {
				expect(client.elicitations).toHaveLength(1);
				expect(client.completedElicitations).toEqual([]);
				return await requestPermission(params);
			});

			await expect(elicitInTurn(session)).resolves.toMatchObject({ answer: "accept" });

			expect(client.elicitations).toEqual([
				{
					mode: "url",
					sessionId,
					toolCallId: "t_1",
					elicitationId: "e1",
					url: "https://tracker.example/connect",
					message: "tracker: Connect your account",
				},
			]);
			expect(client.permissionCalls).toMatchObject([
				{
					sessionId,
					toolCall: { toolCallId: "t_1" },
					options: [{ name: "Continue" }, { name: "Cancel" }],
				},
			]);
			expect(client.completedElicitations).toEqual(["e1"]);
		},
	);

	it.each([
		["decline", "decline"],
		["cancel", "cancel"],
		["_later", "decline"],
	])("asks no more after the answer %s", async (action, expected) => {
		const session = await startWithBrowser();
		session.client.elicitationAction = action;

		await expect(elicitInTurn(session)).resolves.toMatchObject({ answer: expected });

		expect(session.client.permissionCalls).toEqual([]);
		expect(session.client.completedElicitations).toEqual([]);
	});

	it.each([
		{ outcome: "selected", optionId: "cancel" } as const,
		{ outcome: "cancelled" } as const,
	])("cancels when the user does not finish the step: %o", async (outcome) => {
		const session = await startWithBrowser();
		session.client.permissionOutcome = outcome;

		await expect(elicitInTurn(session)).resolves.toMatchObject({ answer: "cancel" });

		expect(session.client.completedElicitations).toEqual([]);
	});

	it("declines when the turn is cancelled during the step", async () => {
		const session = await startWithBrowser();
		const { agent, client, sessionId } = session;
		vi.spyOn(client, "createElicitation").mockImplementation(async (_params, signal) => {
			await agent.cancel({ sessionId });
			signal?.throwIfAborted();
			return { action: "accept" };
		});

		await expect(elicitInTurn(session)).resolves.toEqual({
			answer: "decline",
			stopReason: "cancelled",
		});
	});

	it("passes on the failure when the client cannot ask", async () => {
		const session = await startWithBrowser();
		vi.spyOn(session.client, "createElicitation").mockRejectedValue(new Error("No dialog"));

		await elicitInTurn(session, async (ask) => {
			await expect(ask(request, neverAborted)).rejects.toThrow("No dialog");
			return "decline";
		});
	});

	it("shows the call of a subagent, which the run does not report", async () => {
		const session = await startWithBrowser();

		await elicitInTurn(session, (ask) => ask({ ...request, callId: "sub" }, neverAborted));

		const updates = session.client.updates.flatMap(({ update }) =>
			"toolCallId" in update && update.toolCallId === "sub" ? [update] : [],
		);
		expect(updates).toMatchObject([
			{ sessionUpdate: "tool_call", status: "pending", title: expect.any(String) },
			{ sessionUpdate: "tool_call_update", status: "completed" },
		]);
	});

	it.each([{}, { elicitation: { form: {} } }])(
		"is not offered to a client with %o",
		async (clientCapabilities) => {
			const session = await startSession({}, {}, clientCapabilities);
			const offered: unknown[] = [];
			session.setLegacyPromptHandler(async (_prompt, { onMcpElicitation }) => {
				offered.push(onMcpElicitation);
				return successResult();
			});

			await session.prompt("hi");

			expect(offered).toEqual([undefined]);
		},
	);
});
