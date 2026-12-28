import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CursorNativeAcpClient } from "../cursor-native-acp-client.js";
import { noopLogger } from "./test-support.js";

let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "cursor-native-acp-"));
});

afterEach(async () => {
	for (const pid of await startedPids()) {
		if (isAlive(pid)) {
			process.kill(pid, "SIGKILL");
		}
	}
	await rm(directory, { recursive: true, force: true });
});

/** The processes that the stub agent has started so far, in order. */
async function startedPids(): Promise<number[]> {
	const text = await readFile(join(directory, "pids"), "utf8").catch(() => "");
	return text.split("\n").filter(Boolean).map(Number);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Starts a client with a stub agent that answers every ACP request. `setup` runs in the
 * stub first; it can set `failAuth`.
 */
async function createClient(setup: string) {
	const command = join(directory, "stub-agent.cjs");
	await writeFile(
		command,
		`#!${process.execPath}
const fs = require("node:fs");
const pidFile = ${JSON.stringify(join(directory, "pids"))};
const isFirst = !fs.existsSync(pidFile);
let failAuth = false;
${setup}
fs.appendFileSync(pidFile, process.pid + "\\n");
setInterval(() => {}, 1000);
require("node:readline")
	.createInterface({ input: process.stdin })
	.on("line", (line) => {
		const { id, method } = JSON.parse(line);
		const answers = {
			initialize: { protocolVersion: 1 },
			authenticate: {},
			"session/new": { sessionId: "native-" + process.pid },
		};
		const answer =
			method === "authenticate" && failAuth
				? { error: { code: -32000, message: "not logged in" } }
				: { result: answers[method] };
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
	});
`,
	);
	await chmod(command, 0o755);
	const onUnexpectedClose = vi.fn();
	const client = new CursorNativeAcpClient(
		{ command, cwd: directory, logger: noopLogger },
		{
			onSessionUpdate() {},
			onRequestPermission: () => ({ outcome: { outcome: "cancelled" } }),
			onUnexpectedClose,
		},
	);
	return { client, onUnexpectedClose };
}

describe("CursorNativeAcpClient", () => {
	it("stops the process when the start fails", async () => {
		const { client, onUnexpectedClose } = await createClient("failAuth = true;");

		await expect(client.createSessionBackend()).rejects.toThrow("not logged in");

		const [pid] = await startedPids();
		await vi.waitFor(() => expect(isAlive(pid!)).toBe(false));
		expect(client.alive).toBe(false);
		expect(onUnexpectedClose).not.toHaveBeenCalled();
	});

	it("keeps the newer process when one that failed to start ends late", async () => {
		// The first process ignores SIGTERM, so it ends only after the second one runs.
		const { client, onUnexpectedClose } = await createClient(`
if (isFirst) {
	failAuth = true;
	process.on("SIGTERM", () => {});
}
`);
		await expect(client.createSessionBackend()).rejects.toThrow("not logged in");
		const session = await client.createSessionBackend();

		const [first, second] = await startedPids();
		expect(isAlive(first!)).toBe(true);
		await vi.waitFor(() => expect(isAlive(first!)).toBe(false), 5_000);

		expect(client.alive).toBe(true);
		expect(client.nativeSessionId).toBe(session.sessionId);
		expect(onUnexpectedClose).not.toHaveBeenCalled();
		await client.close();
		expect(isAlive(second!)).toBe(false);
	});

	it("kills a process that ignores SIGTERM when it closes", async () => {
		const { client } = await createClient('process.on("SIGTERM", () => {});');
		await client.createSessionBackend();
		const [pid] = await startedPids();

		await client.close();

		expect(isAlive(pid!)).toBe(false);
		expect(client.alive).toBe(false);
	});
});
