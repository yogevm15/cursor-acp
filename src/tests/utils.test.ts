import { spawn } from "node:child_process";
import { once } from "node:events";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateChild } from "../child-process.js";
import {
	KeyedQueue,
	nodeToWebWritable,
	readTrimmedEnv,
	stripAnsi,
	truncateText,
} from "../utils.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("stripAnsi", () => {
	it("removes escape sequences without eating the text after them", () => {
		expect(stripAnsi("\u001b(BLogged \u001b[3~in\u001b[0m")).toBe("Logged in");
		expect(stripAnsi("\u001b7saved\u001b8")).toBe("saved");
		expect(stripAnsi("\u001b[38:2::1:2:3mX\u001b[>4;1mY")).toBe("XY");
	});

	it("removes whole titles and hyperlinks", () => {
		expect(stripAnsi("\u001b]0;Cursor Agent; a b\u0007chat-1")).toBe("chat-1");
		expect(stripAnsi("\u001b]8;;https://a.b/c d\u001b\\link\u001b]8;;\u001b\\")).toBe("link");
	});
});

describe("KeyedQueue", () => {
	it("runs the work of one key in order, also after a failure", async () => {
		const queue = new KeyedQueue();
		const log: string[] = [];
		let failFirst!: (error: Error) => void;
		const first = queue.run(
			"a",
			async () =>
				await new Promise((_resolve, reject) => {
					failFirst = reject;
				}),
		);
		const second = queue.run("a", async () => log.push("a"));
		await queue.run("b", async () => log.push("b"));
		failFirst(new Error("failed"));

		await expect(first).rejects.toThrow("failed");
		await second;
		expect(log).toEqual(["b", "a"]);
	});
});

describe("truncateText", () => {
	it("keeps short text and cuts long text", () => {
		expect(truncateText("abc", 3)).toBe("abc");
		expect(truncateText("abcd", 3)).toBe("abc");
	});

	it("does not split a surrogate pair", () => {
		expect(truncateText("ab\u{1f600}c", 3)).toBe("ab");
		expect(truncateText("ab\u{1f600}c", 4)).toBe("ab\u{1f600}");
	});
});

describe("readTrimmedEnv", () => {
	it("treats a blank value as not set", () => {
		vi.stubEnv("CURSOR_ACP_TEST_VALUE", " x ");
		expect(readTrimmedEnv("CURSOR_ACP_TEST_VALUE")).toBe("x");
		vi.stubEnv("CURSOR_ACP_TEST_VALUE", "  ");
		expect(readTrimmedEnv("CURSOR_ACP_TEST_VALUE")).toBeUndefined();
	});
});

describe("nodeToWebWritable", () => {
	it("reports a broken pipe as a stream error instead of an uncaught event", async () => {
		const broken = new Writable({
			write(_chunk, _encoding, callback) {
				callback(new Error("write EPIPE"));
			},
		});
		const writer = nodeToWebWritable(broken).getWriter();
		writer.closed.catch(() => undefined);

		await expect(writer.write(new Uint8Array([1]))).rejects.toThrow("write EPIPE");
		await expect(writer.write(new Uint8Array([2]))).rejects.toThrow("write EPIPE");
	});
});

describe("terminateChild", () => {
	it("kills a process that ignores SIGTERM", async () => {
		const child = spawn(
			process.execPath,
			["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e3); console.log(1)"],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		await once(child.stdout, "data");

		terminateChild(child, 50);

		const [, signal] = await once(child, "exit");
		expect(signal).toBe("SIGKILL");
	});
});
