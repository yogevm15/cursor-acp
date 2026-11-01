import { describe, expect, it } from "vitest";
import { AssistantReply } from "../assistant-reply.js";

describe("AssistantReply", () => {
	it("keeps one message id for the text and thoughts of a step", () => {
		const reply = new AssistantReply();
		const thought = reply.thought();
		const first = reply.text("Hello");
		const second = reply.text(" there");

		expect(first).toBe(thought);
		expect(second).toBe(first);
		expect(reply.take()).toEqual({ text: "Hello there", messageIds: [first] });
	});

	it("starts a new step at endStep and when a thought follows text", () => {
		const reply = new AssistantReply();
		const beforeTool = reply.text("Listing files.");
		reply.endStep();
		const afterTool = reply.text("Found two.");
		const thought = reply.thought();
		const afterThought = reply.text("Done.");

		expect(new Set([beforeTool, afterTool, thought]).size).toBe(3);
		expect(afterThought).toBe(thought);
		expect(reply.take()).toEqual({
			text: "Listing files.\n\nFound two.\n\nDone.",
			messageIds: [beforeTool, afterTool, thought],
		});
	});

	it("does not start a step for an endStep without text", () => {
		const reply = new AssistantReply();
		reply.endStep();
		reply.endStep();
		const id = reply.text("Only text");

		expect(reply.take()).toEqual({ text: "Only text", messageIds: [id] });
	});

	it("takes each part once and starts the next part in a new step", () => {
		const reply = new AssistantReply();
		const first = reply.text("Before the message.");
		expect(reply.take()).toEqual({ text: "Before the message.", messageIds: [first] });
		expect(reply.take()).toBeUndefined();

		const second = reply.text("After the message.");
		expect(second).not.toBe(first);
		expect(reply.take()).toEqual({ text: "After the message.", messageIds: [second] });
	});
});
