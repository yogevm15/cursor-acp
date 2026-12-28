import type { SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import type { CursorModelDescriptor } from "../model-types.js";
import { recordSessionMeta } from "../session-storage.js";
import {
	createAgentTestHarness,
	historyLines,
	isAgentText,
	startSession,
	useTempConfigDir,
} from "./agent-test-harness.js";
import { getSessionState, initRequest, newSessionRequest } from "./test-support.js";

useTempConfigDir();

const SDK_MODELS: CursorModelDescriptor[] = [
	{ modelId: "auto", name: "Auto" },
	{
		modelId: "gpt-5.6",
		name: "GPT-5.6",
		aliases: ["gpt-latest"],
		parameters: [
			{ id: "reasoning", values: [{ value: "low" }, { value: "high" }] },
			{ id: "fast", values: [{ value: "false" }, { value: "true" }] },
			{ id: "context", values: [{ value: "200k" }, { value: "1m" }] },
		],
		variants: [
			{
				params: [
					{ id: "reasoning", value: "low" },
					{ id: "fast", value: "false" },
					{ id: "context", value: "200k" },
				],
				isDefault: true,
			},
		],
	},
	{ modelId: "grok-4", name: "Grok 4" },
	{ modelId: "grok-4-fast", name: "Grok 4 Fast" },
];

const CLI_MODELS: CursorModelDescriptor[] = [
	"auto",
	"grok-4",
	"grok-4-fast",
	"gpt-5.5-medium",
	"gpt-5.5-high",
].map((modelId) => ({ modelId, name: modelId }));

function currentValues(options: SessionConfigOption[] | null | undefined) {
	return Object.fromEntries((options ?? []).map((option) => [option.id, option.currentValue]));
}

function modelValues(options: SessionConfigOption[]): string[] {
	const model = options.find((option) => option.id === "model");
	return model?.type === "select"
		? model.options.flatMap((option) => ("value" in option ? [option.value] : []))
		: [];
}

function configUpdates(updates: SessionNotification[]): SessionConfigOption[][] {
	return updates.flatMap(({ update }) =>
		update.sessionUpdate === "config_option_update" ? [update.configOptions] : [],
	);
}

/** Fails until `online` is set. */
function unreliableModelList(models: CursorModelDescriptor[]) {
	const list = {
		online: false,
		listModels: vi.fn(async () => {
			if (!list.online) {
				throw new Error("offline");
			}
			return models;
		}),
	};
	return list;
}

describe("picking a model", () => {
	type Pick = (
		session: Awaited<ReturnType<typeof startSession>>,
		modelId: string,
	) => Promise<unknown>;
	const ways: Array<[string, Pick]> = [
		[
			"the model option",
			async ({ agent, sessionId }, value) =>
				await agent.setSessionConfigOption({ sessionId, configId: "model", value }),
		],
		[
			"session/set_model",
			async ({ agent, sessionId }, modelId) =>
				await agent.extMethod("session/set_model", { sessionId, modelId }),
		],
		["/model", async ({ prompt }, modelId) => await prompt(`/model ${modelId}`)],
	];

	describe.each(ways)("with %s", (_name, pick) => {
		it.each([
			["CLI", CLI_MODELS],
			["SDK", SDK_MODELS],
		])("wins over an earlier fast choice in an %s catalog", async (_kind, models) => {
			const session = await startSession({ models });
			const { agent, sessionId } = session;
			await pick(session, "grok-4");
			await agent.setSessionConfigOption({ sessionId, configId: "fast", value: "true" });
			expect(getSessionState(agent, sessionId).modelId).toBe("grok-4-fast");

			await pick(session, "grok-4");

			expect(getSessionState(agent, sessionId)).toMatchObject({
				modelId: "grok-4",
				fastValue: "false",
			});
		});

		it("wins over an earlier thinking level", async () => {
			const session = await startSession({ models: CLI_MODELS });
			await pick(session, "gpt-5.5-high");
			await pick(session, "gpt-5.5-medium");

			expect(getSessionState(session.agent, session.sessionId)).toMatchObject({
				modelId: "gpt-5.5-medium",
				thinkingLevel: "medium",
			});
		});

		it("keeps earlier choices for a model with SDK parameters", async () => {
			const session = await startSession({ models: SDK_MODELS });
			const { agent, sessionId } = session;
			await pick(session, "gpt-5.6");
			await agent.setSessionConfigOption({ sessionId, configId: "thinking", value: "high" });
			await pick(session, "auto");
			await pick(session, "gpt-5.6");

			expect(getSessionState(agent, sessionId)).toMatchObject({
				modelId: "gpt-5.6",
				thinkingLevel: "high",
			});
		});

		it("reads bracket values and aliases", async () => {
			const session = await startSession({ models: SDK_MODELS });
			await pick(session, "gpt-latest[reasoning=high,fast=true]");

			expect(getSessionState(session.agent, session.sessionId)).toMatchObject({
				modelId: "gpt-5.6",
				thinkingLevel: "high",
				fastValue: "true",
			});
		});
	});

	it("reads the values of a CLI id that the SDK does not list", async () => {
		const { agent, client, prompt, sessionId } = await startSession({ models: SDK_MODELS });
		await prompt("/model gpt-5.6-high-fast");

		expect(client.updates.some(isAgentText("Model set to gpt-5.6"))).toBe(true);
		expect(getSessionState(agent, sessionId)).toMatchObject({
			modelId: "gpt-5.6",
			thinkingLevel: "high",
			fastValue: "true",
		});
	});

	it("answers /model with the model that is selected", async () => {
		const { client, prompt } = await startSession({ models: SDK_MODELS });
		await prompt("/model gpt-5.6-fast");

		expect(client.updates.some(isAgentText("Model set to gpt-5.6"))).toBe(true);
	});

	it.each([
		["gpt-5.4-high", "SDK", SDK_MODELS],
		["", "SDK", SDK_MODELS],
		["no-such-model", "CLI", CLI_MODELS],
	])("rejects the unknown model '%s' in an %s catalog", async (modelId, _kind, models) => {
		const { agent, sessionId } = await startSession({ models });

		await expect(
			agent.setSessionConfigOption({ sessionId, configId: "model", value: modelId }),
		).rejects.toMatchObject({ code: -32602 });
		await expect(
			agent.extMethod("session/set_model", { sessionId, modelId }),
		).rejects.toMatchObject({ code: -32602 });
		expect(getSessionState(agent, sessionId).modelId).toBe("auto");
	});

	it("rejects a session/set_model request without a model", async () => {
		const { agent, sessionId } = await startSession();

		await expect(agent.extMethod("session/set_model", { sessionId })).rejects.toMatchObject({
			code: -32602,
		});
	});

	it("accepts every model while the models cannot be listed", async () => {
		const { agent, sessionId } = await startSession(unreliableModelList([]));

		const { configOptions } = await agent.setSessionConfigOption({
			sessionId,
			configId: "model",
			value: "gpt-5.6",
		});
		expect(currentValues(configOptions)).toMatchObject({ model: "gpt-5.6" });
	});
});

describe("model parameter options", () => {
	it.each([
		["fast", "maybe", "Invalid fast mode: maybe"],
		["thinking", "max", "Invalid thinking level: max"],
		["context", "5m", "Invalid context window: 5m"],
	])("explains a value of %s that cannot be set", async (configId, value, invalid) => {
		const { agent, sessionId } = await startSession({ models: SDK_MODELS });
		const set = async () => await agent.setSessionConfigOption({ sessionId, configId, value });

		await expect(set()).rejects.toThrow("is not supported for the current model");
		await agent.setSessionConfigOption({ sessionId, configId: "model", value: "gpt-5.6" });
		await expect(set()).rejects.toThrow(invalid);
	});

	it("rejects an unknown option", async () => {
		const { agent, sessionId } = await startSession();
		await expect(
			agent.setSessionConfigOption({ sessionId, configId: "toString", value: "x" }),
		).rejects.toThrow("Unknown config option: toString");
	});

	it("applies a fast default to a model with a separate fast model", async () => {
		const { agent } = createAgentTestHarness({ models: SDK_MODELS });
		await agent.initialize(initRequest());
		const { configOptions } = await agent.newSession(
			newSessionRequest({ model: "grok-4", fast: true }),
		);
		expect(currentValues(configOptions)).toMatchObject({ model: "grok-4-fast", fast: "true" });
	});
});

describe("bracket values in the default model", () => {
	async function open(initialize: object, newSession: object = {}) {
		const { agent } = createAgentTestHarness({ models: SDK_MODELS });
		await agent.initialize(initRequest(initialize));
		const session = await agent.newSession(newSessionRequest(newSession));
		const options = await agent.sessionOptions({ cwd: "/tmp/project" });
		return {
			session: currentValues(session.configOptions),
			options: currentValues(options.configOptions),
		};
	}

	it("win over the general defaults, in session/new and session/options", async () => {
		const { session, options } = await open({
			default_model: "gpt-5.6[reasoning=high,fast=true]",
			default_thinking: "low",
		});
		const expected = { model: "gpt-5.6", thinking: "high", fast: "true", context: "200k" };
		expect(session).toMatchObject(expected);
		expect(options).toMatchObject(expected);
	});

	it("can name the context window", async () => {
		const { session, options } = await open({
			default_model: "gpt-5.6[context=1m,reasoning=high]",
			default_context: "200k",
		});
		const expected = { model: "gpt-5.6", thinking: "high", context: "1m" };
		expect(session).toMatchObject(expected);
		expect(options).toMatchObject(expected);
	});

	it("can come from a CLI id, and lose against an explicit value", async () => {
		const { session } = await open(
			{ default_model: "gpt-5.6-high-fast" },
			{ default_config_options: { fast: false } },
		);
		expect(session).toMatchObject({ model: "gpt-5.6", thinking: "high", fast: "false" });
	});

	it("win over the general defaults as a CLI id", async () => {
		const { session, options } = await open({
			default_model: "gpt-5.6-high-fast",
			default_thinking: "low",
			default_fast: false,
		});
		const expected = { model: "gpt-5.6", thinking: "high", fast: "true" };
		expect(session).toMatchObject(expected);
		expect(options).toMatchObject(expected);
	});

	it("are read when only the fast value is given", async () => {
		const { session } = await open({}, { default_model: "gpt-5.6[fast=true]" });
		expect(session).toMatchObject({ model: "gpt-5.6", fast: "true" });
	});

	it("lose against an explicit value of the request", async () => {
		const { session } = await open(
			{ default_model: "gpt-5.6[reasoning=high]" },
			{ thinking: "low" },
		);
		expect(session).toMatchObject({ model: "gpt-5.6", thinking: "low" });
	});

	it("fall back to the model default when the model does not offer them", async () => {
		const { session } = await open({ default_model: "gpt-5.6[reasoning=extreme]" });
		expect(session).toMatchObject({ model: "gpt-5.6", thinking: "low" });
	});
});

it("reads a CLI id that an earlier version saved with the values of the model", async () => {
	await recordSessionMeta("/tmp/project", "saved", {
		modelId: "gpt-5.6-high-fast",
		thinkingLevel: "low",
		fastValue: "false",
	});
	const { agent } = createAgentTestHarness({ models: SDK_MODELS });
	await agent.initialize(initRequest());
	const saved = { sessionId: "saved", cwd: "/tmp/project" };
	const loaded = await agent.loadSession(saved);
	expect(currentValues(loaded.configOptions)).toMatchObject({
		model: "gpt-5.6",
		thinking: "high",
		fast: "true",
	});

	await agent.setSessionConfigOption({ sessionId: "saved", configId: "fast", value: "false" });
	const again = await agent.loadSession(saved);
	expect(currentValues(again.configOptions)).toMatchObject({ thinking: "high", fast: "false" });
});

describe("a session that was created without a model list", () => {
	const request = { model: "gpt-5.6", thinking: "high", context: "1m" };

	async function openOffline(auth: Parameters<typeof createAgentTestHarness>[0] = {}) {
		const models = unreliableModelList(SDK_MODELS);
		const harness = createAgentTestHarness({ ...auth, listModels: models.listModels });
		await harness.agent.initialize(initRequest());
		const created = await harness.agent.newSession(newSessionRequest(request));
		expect(currentValues(created.configOptions)).toEqual({
			mode: "auto-review",
			model: "gpt-5.6",
		});
		await vi.waitFor(() => expect(harness.client.updates).not.toHaveLength(0));
		const { sessionId } = created;
		return {
			...harness,
			models,
			sessionId,
			prompt: async (text: string) =>
				await harness.agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
		};
	}

	const restored = { model: "gpt-5.6", thinking: "high", context: "1m", fast: "false" };

	function loggedOutAuth() {
		let loggedIn = false;
		const status = async () =>
			loggedIn
				? { loggedIn: true as const, account: "u@e", raw: "" }
				: { loggedIn: false as const, raw: "" };
		return {
			status,
			login: async () => {
				loggedIn = true;
				return { code: 0, stdout: "", stderr: "" };
			},
			ensureLoggedIn: async () => {
				loggedIn = true;
				return await status();
			},
		};
	}

	it("gets the models and its configured values after /login", async () => {
		const { client, models, prompt } = await openOffline({ auth: loggedOutAuth() });
		models.online = true;
		await prompt("/login");

		const updates = configUpdates(client.updates);
		expect(updates).toHaveLength(1);
		expect(currentValues(updates[0])).toMatchObject(restored);
		expect(modelValues(updates[0]!)).toContain("grok-4");
	});

	it("gets the models after authenticate", async () => {
		const { agent, client, models } = await openOffline({ auth: loggedOutAuth() });
		models.online = true;
		await agent.authenticate({ methodId: "cursor_login" });

		await vi.waitFor(() =>
			expect(currentValues(configUpdates(client.updates).at(-1))).toMatchObject(restored),
		);
	});

	it("can log in while the models cannot be listed", async () => {
		const { agent, client, prompt } = await openOffline({ auth: loggedOutAuth() });
		await prompt("/login");
		expect(client.updates.some(isAgentText("Logged in as u@e"))).toBe(true);

		await expect(agent.authenticate({ methodId: "cursor_login" })).resolves.toBeUndefined();
	});

	it("lists the models again before each prompt until that works", async () => {
		const { client, legacyPromptCalls, models, prompt } = await openOffline();
		await prompt("one");
		expect(configUpdates(client.updates)).toEqual([]);

		models.online = true;
		await prompt("two");
		expect(legacyPromptCalls[1]).toMatchObject({
			modelId: "gpt-5.6",
			thinkingLevel: "high",
			contextValue: "1m",
		});
		expect(legacyPromptCalls[1]?.modelCatalog).toHaveLength(SDK_MODELS.length);
		expect(currentValues(configUpdates(client.updates)[0])).toMatchObject(restored);

		models.listModels.mockClear();
		await prompt("three");
		expect(models.listModels).not.toHaveBeenCalled();
	});

	it("takes over the list that /model has read", async () => {
		const { client, legacyPromptCalls, models, prompt } = await openOffline();
		models.online = true;
		await prompt("/model grok-4-fast");

		const last = configUpdates(client.updates).at(-1)!;
		expect(currentValues(last)).toMatchObject({ model: "grok-4-fast", fast: "true" });
		expect(modelValues(last)).toContain("grok-4-fast");
		await prompt("hello");
		expect(legacyPromptCalls[0]?.modelCatalog).toHaveLength(SDK_MODELS.length);
	});

	it("does not change another session during its turn", async () => {
		const { agent, client, models, prompt, sessionId, setLegacyPromptHandler } =
			await openOffline();
		let finish!: () => void;
		const blocked = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const started = vi.fn();
		setLegacyPromptHandler(async () => {
			started();
			await blocked;
			return {
				events: [],
				resultEvent: { type: "result", subtype: "success", is_error: false },
				stderr: "",
				exitCode: 0,
			};
		});
		const running = prompt("hello");
		await vi.waitFor(() => expect(started).toHaveBeenCalled());
		const idle = await agent.newSession(newSessionRequest(request));

		models.online = true;
		await agent.authenticate({ methodId: "cursor_login" });
		await vi.waitFor(() =>
			expect(getSessionState(agent, idle.sessionId).thinkingLevel).toBe("high"),
		);
		expect(getSessionState(agent, sessionId).modelCatalog).toHaveLength(1);
		expect(client.updates.filter((update) => update.sessionId === sessionId)).toHaveLength(1);

		finish();
		await running;
	});
});

describe("/model while the models cannot be listed", () => {
	it("uses the models that the session knows", async () => {
		const models = unreliableModelList(SDK_MODELS);
		models.online = true;
		const { agent, client, prompt, sessionId } = await startSession(models);
		models.online = false;

		await prompt("/model gpt-5.6");

		expect(client.updates.some(isAgentText("Model set to gpt-5.6"))).toBe(true);
		expect(getSessionState(agent, sessionId).modelId).toBe("gpt-5.6");
	});

	it.each(["/model", "/model gpt-5.6"])(
		"answers %s with the reason when the session knows no models",
		async (command) => {
			const { client, prompt, sessionId } = await startSession(
				unreliableModelList(SDK_MODELS),
			);
			await expect(prompt(command)).resolves.toEqual({ stopReason: "end_turn" });

			const reply =
				"Current model: auto\nUnable to list models: offline\nIf you are not logged in, run /login.";
			expect(client.updates.some(isAgentText(reply))).toBe(true);
			expect(await historyLines("/tmp/project", sessionId)).toEqual([
				`user: ${command}`,
				`assistant: ${reply}`,
			]);
		},
	);
});
