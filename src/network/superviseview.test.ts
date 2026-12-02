import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { viewPaths } from "../share/view.ts";
import { superviseView, VIEW_PROBE_TIMEOUT_MS } from "./helper.ts";

const SANDBOX = "project-0123abcd";

describe("superviseView()", () => {
	let root: string;
	const saved = process.env.XDG_DATA_HOME;
	/** What the helper did to the view and the VM, in order. */
	let calls: string[];
	let probes: number;
	let alive: boolean;
	/** Answers the probe in flight; until then it hangs. */
	let answer: () => void;
	let checkView: () => Promise<void>;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-supervise-"));
		process.env.XDG_DATA_HOME = root;
		await mkdir(viewPaths(SANDBOX).dir, { recursive: true });
	});

	beforeEach(() => {
		calls = [];
		probes = 0;
		alive = true;
		answer = () => {};
		checkView = superviseView(
			SANDBOX,
			{
				path: viewPaths(SANDBOX).mount,
				masked: [".env"],
				alive: async () => alive,
				probe: () => {
					probes += 1;
					return new Promise((resolve) => {
						answer = resolve;
					});
				},
				kill: async () => {
					calls.push("kill the view");
				},
				stop: async () => {
					calls.push("stop the view");
				},
			},
			async () => {
				calls.push("stop the VM");
			},
		);
	});

	beforeEach(() => {
		mock.timers.enable({ apis: ["Date"], now: 0 });
		mock.method(console, "error", () => {});
	});

	afterEach(async () => {
		mock.timers.reset();
		mock.restoreAll();
		process.env.XDG_DATA_HOME = saved;
		await rm(root, { recursive: true, force: true });
	});

	async function stopReason(): Promise<string> {
		return readFile(viewPaths(SANDBOX).stopped, "utf8");
	}

	describe("with a view that answers", () => {
		beforeEach(async () => {
			await checkView();
			answer();
			await setImmediate();
			mock.timers.tick(VIEW_PROBE_TIMEOUT_MS + 1);
			await checkView();
		});

		it("probes it again on the next check", () => {
			assert.equal(probes, 2);
		});

		it("leaves the VM running", () => {
			assert.deepEqual(calls, []);
		});
	});

	describe("when the view exits", () => {
		beforeEach(async () => {
			alive = false;
			await checkView();
		});

		it("stops the VM, with nothing left to kill", () => {
			assert.deepEqual(calls, ["stop the VM"]);
		});

		it("leaves the reason for the next session", async () => {
			assert.equal(
				await stopReason(),
				"playpen stopped the VM: the masking view exited\n",
			);
		});
	});

	describe("when the view stops answering", () => {
		beforeEach(async () => {
			await checkView();
		});

		it("starts no second probe while the first is out", async () => {
			mock.timers.tick(5_000);
			await checkView();
			assert.equal(probes, 1);
		});

		it("leaves the VM running until the probe has hung for the timeout", async () => {
			mock.timers.tick(VIEW_PROBE_TIMEOUT_MS);
			await checkView();
			assert.deepEqual(calls, []);
		});

		describe("for longer than the timeout", () => {
			beforeEach(async () => {
				mock.timers.tick(VIEW_PROBE_TIMEOUT_MS + 1);
				await checkView();
			});

			it("kills the view before it stops the VM", () => {
				assert.deepEqual(calls, ["kill the view", "stop the VM"]);
			});

			it("leaves the reason for the next session", async () => {
				assert.equal(
					await stopReason(),
					"playpen stopped the VM: the masking view stopped responding\n",
				);
			});
		});
	});
});
