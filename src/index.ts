#!/usr/bin/env node

console.log = console.error;
console.info = console.error;
console.warn = console.error;
console.debug = console.error;

process.on("unhandledRejection", (reason, promise) => {
	console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

import { runAcp } from "./run-acp.js";
import { CursorAuth } from "./auth.js";
import { ADAPTER_NAME } from "./settings.js";
import { adapterVersion } from "./version.js";

const USAGE = `Usage: cursor-acp [command]

Runs the ACP server on stdin and stdout when there is no command.

Commands:
  login          Sign in to the Cursor SDK
  logout         Remove the stored Cursor SDK login

Options:
  -h, --help     Show this help
  -v, --version  Show the adapter version
`;

async function main(): Promise<void> {
	const command = process.argv[2];
	if (command === "login") {
		const result = await new CursorAuth().login();
		if (result.stdout) process.stderr.write(`${result.stdout}\n`);
		if (result.stderr) process.stderr.write(`${result.stderr}\n`);
		return;
	}
	if (command === "logout") {
		const result = await new CursorAuth().logout();
		if (result.stdout) process.stderr.write(`${result.stdout}\n`);
		if (result.stderr) process.stderr.write(`${result.stderr}\n`);
		return;
	}
	if (command === "help" || command === "--help" || command === "-h") {
		process.stdout.write(USAGE);
		return;
	}
	if (command === "version" || command === "--version" || command === "-v") {
		process.stdout.write(`${ADAPTER_NAME} ${adapterVersion()}\n`);
		return;
	}
	if (command !== undefined) {
		process.stderr.write(
			`[cursor-acp] Unknown argument: ${command}. Starting the ACP server. See cursor-acp --help.\n`,
		);
	}

	runAcp();
	process.stdin.resume();
}

void main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
