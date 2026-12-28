import type { ChildProcess } from "node:child_process";

const KILL_GRACE_MS = 1_000;

/**
 * Asks a child process to stop, and kills it when it is still running after the grace
 * period. `child.killed` only says that a signal was sent, so it cannot tell whether the
 * process has ended.
 */
export function terminateChild(child: ChildProcess, graceMs: number = KILL_GRACE_MS): void {
	const hasEnded = () => child.exitCode !== null || child.signalCode !== null;
	if (hasEnded()) {
		return;
	}
	const timer = setTimeout(() => {
		if (!hasEnded()) {
			child.kill("SIGKILL");
		}
	}, graceMs);
	timer.unref();
	child.once("exit", () => clearTimeout(timer));
	child.kill("SIGTERM");
}
