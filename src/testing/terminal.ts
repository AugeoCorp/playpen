import type { TestContext } from "node:test";

/** Sets whether stdin is a terminal for the test, and puts it back after. */
export function withTerminal(t: TestContext, terminal: boolean): void {
	const before = process.stdin.isTTY;
	process.stdin.isTTY = terminal;
	t.after(() => {
		process.stdin.isTTY = before;
	});
}
