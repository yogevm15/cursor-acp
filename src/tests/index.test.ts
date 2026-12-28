import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import packageJson from "../../package.json" with { type: "json" };

const runAcp = vi.hoisted(() => vi.fn());
vi.mock("../run-acp.js", () => ({ runAcp }));

describe("cursor-acp command line", () => {
	const originalArgv = process.argv;
	const originalConsole = { ...console };

	beforeEach(() => {
		vi.resetModules();
		runAcp.mockReset();
		vi.spyOn(process, "on").mockReturnValue(process);
		vi.spyOn(process.stdin, "resume").mockReturnValue(process.stdin);
	});

	afterEach(() => {
		process.argv = originalArgv;
		Object.assign(console, originalConsole);
		vi.restoreAllMocks();
	});

	async function run(...args: string[]) {
		const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		process.argv = ["node", "cursor-acp", ...args];
		await import("../index.js");
		return { stdout: stdout.mock.calls.join(""), stderr: stderr.mock.calls.join("") };
	}

	it.each(["--version", "-v", "version"])("prints the version for %s", async (flag) => {
		const { stdout } = await run(flag);
		expect(stdout).toContain(`cursor-acp ${packageJson.version}`);
		expect(runAcp).not.toHaveBeenCalled();
	});

	it.each(["--help", "-h", "help"])("prints the usage for %s", async (flag) => {
		const { stdout } = await run(flag);
		expect(stdout).toContain("Usage: cursor-acp");
		expect(runAcp).not.toHaveBeenCalled();
	});

	it("warns about an unknown argument and starts the server", async () => {
		const { stdout, stderr } = await run("logni");
		expect(stdout).toBe("");
		expect(stderr).toContain("Unknown argument: logni");
		expect(runAcp).toHaveBeenCalledOnce();
	});

	it("starts the server without arguments", async () => {
		const { stdout, stderr } = await run();
		expect(stdout + stderr).toBe("");
		expect(runAcp).toHaveBeenCalledOnce();
	});
});
