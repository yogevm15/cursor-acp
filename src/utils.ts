import { Readable, Writable } from "node:stream";
import { ReadableStream, WritableStream } from "node:stream/web";

export interface Logger {
	log: (...args: unknown[]) => void;
	error: (...args: unknown[]) => void;
	warn?: (...args: unknown[]) => void;
	info?: (...args: unknown[]) => void;
}

export function nodeToWebWritable(nodeStream: Writable): WritableStream<Uint8Array> {
	return new WritableStream<Uint8Array>({
		start(controller) {
			// A broken pipe emits `error` on the Node stream; without a listener it would
			// crash the process.
			nodeStream.on("error", (error) => controller.error(error));
		},
		write(chunk) {
			return new Promise<void>((resolve, reject) => {
				nodeStream.write(Buffer.from(chunk), (err) => {
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				});
			});
		},
	});
}

export function nodeToWebReadable(nodeStream: Readable): ReadableStream<Uint8Array> {
	let closed = false;
	let onData: ((chunk: Buffer) => void) | undefined;
	let onEnd: (() => void) | undefined;
	let onError: ((err: Error) => void) | undefined;
	const detach = () => {
		if (onData) nodeStream.off("data", onData);
		if (onEnd) nodeStream.off("end", onEnd);
		if (onError) nodeStream.off("error", onError);
	};

	return new ReadableStream<Uint8Array>({
		start(controller) {
			onData = (chunk: Buffer) => {
				if (closed) {
					return;
				}
				try {
					controller.enqueue(new Uint8Array(chunk));
				} catch {
					closed = true;
					detach();
				}
			};
			onEnd = () => {
				if (closed) {
					return;
				}
				closed = true;
				detach();
				controller.close();
			};
			onError = (err: Error) => {
				if (closed) {
					return;
				}
				closed = true;
				detach();
				controller.error(err);
			};
			nodeStream.on("data", onData);
			nodeStream.on("end", onEnd);
			nodeStream.on("error", onError);
		},
		cancel() {
			closed = true;
			detach();
		},
	});
}

export function unreachable(value: never, logger: Logger = console): never {
	let valueAsString: string;
	try {
		valueAsString = JSON.stringify(value);
	} catch {
		valueAsString = String(value);
	}
	logger.error(`Unexpected case: ${valueAsString}`);
	throw new Error(`Unexpected case: ${valueAsString}`);
}

/**
 * Terminal strings (titles, hyperlinks) up to BEL or ESC \\, then CSI sequences (colors,
 * cursor), then short escapes. `util.stripVTControlCharacters` leaves parts of a title.
 */
const ANSI_SEQUENCES = new RegExp(
	[
		"\\u001b[\\]PX^_][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
		"\\u001b\\[[0-?]*[ -/]*[@-~]",
		"\\u001b(?:[ -/]*[0-~])?",
	].join("|"),
	"g",
);

/** Removes terminal escape sequences such as colors and hyperlinks. */
export function stripAnsi(text: string): string {
	return text.replace(ANSI_SEQUENCES, "");
}

/** The first `maxLength` UTF-16 units of `text`, without half of a surrogate pair at the end. */
export function truncateText(text: string, maxLength: number): string {
	if (text.length <= maxLength) {
		return text;
	}
	const lastUnit = text.charCodeAt(maxLength - 1);
	const splitsPair = lastUnit >= 0xd800 && lastUnit <= 0xdbff;
	return text.slice(0, splitsPair ? maxLength - 1 : maxLength);
}

/** The value of an environment variable without outer whitespace; `undefined` when empty. */
export function readTrimmedEnv(name: string): string | undefined {
	return process.env[name]?.trim() || undefined;
}

export function sanitizeToolCallId(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return "tool-call";
	}
	return trimmed.replace(/\s+/g, "_");
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
