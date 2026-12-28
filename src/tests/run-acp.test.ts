import { client as createClientApp, methods } from "@agentclientprotocol/sdk/unstable";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CursorAcpAgent } from "../cursor-acp-agent.js";
import { createCursorAcpApp, runAcp } from "../run-acp.js";
import { noopLogger } from "./test-support.js";

describe("createCursorAcpApp", () => {
	it("rejects a second connection and keeps the first one", async () => {
		const onAgentCreated = vi.fn();
		const app = createCursorAcpApp({ logger: noopLogger }, onAgentCreated);
		const initialize = { protocolVersion: 1, clientCapabilities: {} };

		await createClientApp().connectWith(app, async (peer) => {
			expect(() => createClientApp().connect(app)).toThrow(/supports one connection/);
			await expect(peer.request(methods.agent.initialize, initialize)).resolves.toMatchObject(
				{ protocolVersion: 1 },
			);
		});
		expect(onAgentCreated).toHaveBeenCalledOnce();
	});
});

describe("runAcp", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("disposes the agent before it exits when stdout breaks", async () => {
		const stdout = new PassThrough();
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			new PassThrough() as unknown as typeof process.stdin,
		);
		vi.spyOn(process, "stdout", "get").mockReturnValue(
			stdout as unknown as typeof process.stdout,
		);
		vi.spyOn(process, "once").mockReturnValue(process);
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
		let finishDispose = () => {};
		const dispose = vi
			.spyOn(CursorAcpAgent.prototype, "dispose")
			.mockReturnValue(new Promise((resolve) => (finishDispose = resolve)));

		runAcp();
		stdout.emit("error", new Error("write EPIPE"));
		stdout.emit("error", new Error("write EPIPE"));

		expect(dispose).toHaveBeenCalledOnce();
		expect(exit).not.toHaveBeenCalled();
		finishDispose();
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
	});
});
