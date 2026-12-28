import { ChildProcessByStdio, spawn } from "node:child_process";
import { Readable } from "node:stream";
import { terminateChild } from "./child-process.js";
import { getDefaultCursorAgentCommand } from "./cursor-agent-command.js";
import type {
	CursorPromptRun,
	CursorRunner,
	CursorStreamEvent,
	RunPromptOptions,
	RunPromptResult,
} from "./cursor-runner.js";
import { normalizeModelId } from "./model-id.js";
import { parseModelListOutput } from "./slash-commands.js";
import type { CursorModelDescriptor } from "./model-types.js";
import { Logger, stripAnsi } from "./utils.js";

type Environment = Record<string, string | undefined>;

export type CursorCliRunnerLike = CursorRunner;
export type {
	CursorPromptRun,
	CursorStreamEvent,
	RunPromptOptions,
	RunPromptResult,
} from "./cursor-runner.js";

async function runCommand(
	command: string,
	args: string[],
	options?: { cwd?: string; env?: Environment; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
	return await new Promise((resolve, reject) => {
		let timedOut = false;
		const child = spawn(command, args, {
			cwd: options?.cwd,
			env: options?.env ?? process.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const timeout = options?.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					terminateChild(child);
				}, options.timeoutMs)
			: undefined;
		timeout?.unref();

		let stdout = "";
		let stderr = "";

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.on("error", (error) => {
			if (timeout) {
				clearTimeout(timeout);
			}
			reject(error);
		});
		child.on("close", (code) => {
			if (timeout) {
				clearTimeout(timeout);
			}
			resolve({
				code: code ?? 1,
				stdout,
				stderr: timedOut ? `${stderr}\nTimed out after ${options?.timeoutMs}ms` : stderr,
			});
		});
	});
}

/** Time for the process to exit by itself after its result event. */
const RESULT_EVENT_GRACE_MS = 500;

export class CursorCliRunner implements CursorRunner {
	constructor(
		private readonly command: string = getDefaultCursorAgentCommand(),
		private readonly logger: Logger = console,
	) {}

	async listModels(): Promise<CursorModelDescriptor[]> {
		const result = await runCommand(this.command, ["--list-models"], {
			timeoutMs: 10_000,
		});
		const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
		if (result.code !== 0) {
			throw new Error(`Failed to list models: ${output.trim()}`);
		}
		return parseModelListOutput(output);
	}

	async createChat(): Promise<string> {
		const result = await runCommand(this.command, ["create-chat"]);
		if (result.code !== 0) {
			const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
			throw new Error(`Failed to create chat: ${output}`);
		}

		const id = stripAnsi(result.stdout).trim().split(/\r?\n/).at(-1)?.trim();
		if (!id) {
			throw new Error(
				`Cursor create-chat returned empty session id. ${stripAnsi(result.stderr)}`.trim(),
			);
		}
		return id;
	}

	startPrompt(options: RunPromptOptions): CursorPromptRun {
		const args = ["--print", "--output-format", "stream-json"];

		if (options.backendSessionId) {
			args.push("--resume", options.backendSessionId);
		}
		args.push("--workspace", options.workspace);

		if (options.modelId) {
			args.push("--model", normalizeModelId(options.modelId));
		}

		if (options.modeId) {
			args.push("--mode", options.modeId);
		}

		if (options.reviewPolicy === "run-everything") {
			args.push("--force");
		} else if (options.reviewPolicy === "auto-review") {
			args.push("--auto-review");
		}

		if (options.streamPartialOutput) {
			args.push("--stream-partial-output");
		}

		this.logger.log(
			"[cursor-acp] spawning:",
			this.command,
			args.join(" "),
			`<prompt: ${options.prompt.length} chars>`,
		);

		// A prompt can start with a dash, which must not be read as an option.
		const child = spawn(this.command, [...args, "--", options.prompt], {
			env: options.env ?? process.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const completed = this.readPromptStream(child, options.onEvent);

		return {
			completed,
			cancel: () => terminateChild(child),
		};
	}

	private async readPromptStream(
		child: ChildProcessByStdio<null, Readable, Readable>,
		onEvent?: (event: CursorStreamEvent) => Promise<void> | void,
	): Promise<RunPromptResult> {
		let stdoutBuffer = "";
		let stderr = "";
		const events: CursorStreamEvent[] = [];
		let resultEvent: CursorStreamEvent | undefined;
		let settled = false;
		let processing: Promise<void> = Promise.resolve();
		let resultEventTimer: NodeJS.Timeout | null = null;
		const pendingToolCalls = new Set<string>();
		let anonymousPendingToolCalls = 0;

		let resolveDone!: (result: RunPromptResult) => void;
		let rejectDone!: (error: Error) => void;
		const donePromise = new Promise<RunPromptResult>((resolve, reject) => {
			resolveDone = resolve;
			rejectDone = reject;
		});

		const clearResultTimer = (): void => {
			if (resultEventTimer) {
				clearTimeout(resultEventTimer);
				resultEventTimer = null;
			}
		};

		const processLine = async (line: string): Promise<void> => {
			if (settled || !line.trim()) {
				return;
			}

			let parsed: CursorStreamEvent;
			try {
				parsed = JSON.parse(line) as CursorStreamEvent;
			} catch (error) {
				throw new Error(`Failed to parse Cursor NDJSON line: ${line}. ${String(error)}`);
			}

			events.push(parsed);

			if (parsed.type === "tool_call") {
				const callId =
					typeof parsed.call_id === "string" && parsed.call_id.length > 0
						? parsed.call_id
						: null;
				if (parsed.subtype === "started") {
					if (callId) {
						pendingToolCalls.add(callId);
					} else {
						anonymousPendingToolCalls += 1;
					}
				}
				if (parsed.subtype === "completed") {
					if (callId) {
						pendingToolCalls.delete(callId);
					} else if (anonymousPendingToolCalls > 0) {
						anonymousPendingToolCalls -= 1;
					}
				}
			}

			if (parsed.type === "result") {
				resultEvent = parsed;
			}

			if (onEvent) {
				await onEvent(parsed);
			}

			if (resultEvent && pendingToolCalls.size === 0 && anonymousPendingToolCalls === 0) {
				clearResultTimer();
				resultEventTimer = setTimeout(() => {
					void processing
						.then(() => {
							if (settled || !resultEvent) {
								return;
							}
							succeed({
								events,
								resultEvent,
								stderr,
								exitCode: child.exitCode ?? 0,
							});
							terminateChild(child);
						})
						.catch((error) => {
							fail(error as Error);
						});
				}, RESULT_EVENT_GRACE_MS);
				resultEventTimer.unref();
			}
		};

		const fail = (error: Error): void => {
			if (!settled) {
				settled = true;
				clearResultTimer();
				rejectDone(error);
			}
		};

		const succeed = (result: RunPromptResult): void => {
			if (!settled) {
				settled = true;
				clearResultTimer();
				resolveDone(result);
			}
		};

		const enqueueLine = (line: string): void => {
			processing = processing
				.then(() => processLine(line))
				.catch((error) => {
					if (!settled) {
						child.kill("SIGKILL");
						fail(error as Error);
					}
				});
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdoutBuffer += chunk;

			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";

			for (const line of lines) {
				enqueueLine(line);
			}
		});

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		child.on("error", (error) => {
			fail(error);
		});

		child.on("close", (code) => {
			void (async () => {
				await processing;
				clearResultTimer();
				if (stdoutBuffer.trim().length > 0) {
					await processLine(stdoutBuffer);
				}

				if (!resultEvent) {
					const cleaned = stripAnsi(stderr).trim();
					throw new Error(
						`Cursor CLI exited without result event (exit=${code ?? 1}). ${cleaned}`.trim(),
					);
				}

				succeed({
					events,
					resultEvent,
					stderr,
					exitCode: code ?? 1,
				});
			})().catch((error) => {
				fail(error as Error);
			});
		});

		return await donePromise;
	}
}
