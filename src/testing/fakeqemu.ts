import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";

/**
 * A process whose argv reads, in /proc, as a qemu Lima started with `pidFile`,
 * killed when the test ends. Writing its pid to `pidFile` is left to the test.
 */
export async function fakeQemu(
	t: TestContext,
	pidFile: string,
): Promise<ChildProcess & { pid: number }> {
	const child = spawn(
		process.execPath,
		["-e", "setInterval(() => {}, 60_000)", "--", "-pidfile", pidFile],
		{ argv0: "qemu-system-x86_64", stdio: "ignore" },
	);
	t.after(() => child.kill("SIGKILL"));
	await once(child, "spawn");
	assert.ok(child.pid !== undefined, "could not start the stand-in qemu");
	return child as ChildProcess & { pid: number };
}
