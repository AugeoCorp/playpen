import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { VIEW_PROBE_TIMEOUT_MS, type View, viewPaths } from "../share/view.ts";
import { POLL_MS, superviseView, viewCheck } from "./helper.ts";

const SANDBOX = "project-0123abcd";
const HOUR_MS = 3_600_000;

/** What the helper did to the view and the VM, in order. */
let calls: string[];
let probes: number;
let alive: boolean;
/** Answers the probe in flight, true while its connection holds; until then it hangs. */
let answer: (answered: boolean) => void;
/** Settles the probe in flight as a stat that could not run at all. */
let probeFails: (err: Error) => void;
/** How many more times taking the view's mount off the mountpoint fails. */
let unmountFailures: number;
/** Milliseconds on the monotonic clock. */
let monotonic: number;

function fakeView(): View {
	return {
		path: viewPaths(SANDBOX).mount,
		masked: [".env"],
		version: 1,
		alive: async () => alive,
		probe: () => {
			probes += 1;
			return new Promise((resolve, reject) => {
				answer = resolve;
				probeFails = reject;
			});
		},
		kill: async () => {
			calls.push("kill the view");
		},
		stop: async () => {
			calls.push("stop the view");
			if (unmountFailures > 0) {
				unmountFailures -= 1;
				throw new Error("fusermount3: not found");
			}
		},
	};
}

let root: string;
const saved = process.env.XDG_DATA_HOME;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "playpen-supervise-"));
	process.env.XDG_DATA_HOME = root;
	await mkdir(viewPaths(SANDBOX).dir, { recursive: true });
	calls = [];
	probes = 0;
	alive = true;
	answer = () => {};
	probeFails = () => {};
	unmountFailures = 0;
	monotonic = 0;
	mock.method(performance, "now", () => monotonic);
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

describe("viewCheck()", () => {
	let checkView: () => Promise<void>;
	let stopFails: boolean;

	/** Whether the reason was on disk when the VM was first stopped. */
	let reasonBeforeStop: boolean | undefined;

	beforeEach(() => {
		stopFails = false;
		reasonBeforeStop = undefined;
		checkView = viewCheck(SANDBOX, fakeView(), async () => {
			calls.push("stop the VM");
			reasonBeforeStop ??= await stopReason().then(
				() => true,
				() => false,
			);
			if (stopFails) throw new Error("limactl stop failed");
		});
	});

	describe("with a view that answers", () => {
		beforeEach(async () => {
			await checkView();
			answer(true);
			await setImmediate();
			monotonic += VIEW_PROBE_TIMEOUT_MS + 1;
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

		it("takes its mount off the mountpoint, with nothing left to kill, before it stops the VM", () => {
			assert.deepEqual(calls, ["stop the view", "stop the VM"]);
		});

		it("leaves the reason for the next session", async () => {
			assert.equal(
				await stopReason(),
				"playpen is stopping the VM: the masking view exited\n",
			);
		});

		it("writes the reason before the stop that ends the session's shell", () => {
			assert.equal(reasonBeforeStop, true);
		});
	});

	describe("when the probe finds the view's connection gone, with its process still running", () => {
		beforeEach(async () => {
			await checkView();
			answer(false);
			await setImmediate();
			await checkView();
		});

		it("kills the view and takes its mount off the mountpoint before it stops the VM, without waiting out the timeout", () => {
			assert.deepEqual(calls, [
				"kill the view",
				"stop the view",
				"stop the VM",
			]);
		});

		it("leaves the reason for the next session", async () => {
			assert.equal(
				await stopReason(),
				"playpen is stopping the VM: the masking view stopped responding\n",
			);
		});
	});

	describe("when the stat cannot be run at all", () => {
		beforeEach(async () => {
			await checkView();
			probeFails(new Error("stat: Permission denied"));
			await setImmediate();
			await checkView();
		});

		it("leaves the VM running, since that says nothing of the view", () => {
			assert.deepEqual(calls, []);
		});

		it("probes again on the next check", () => {
			assert.equal(probes, 2);
		});
	});

	describe("when the view exits and its mount cannot be taken off at first", () => {
		beforeEach(async () => {
			alive = false;
			unmountFailures = 1;
			await checkView();
			await checkView();
		});

		it("stops the VM anyway, then tries the unmount again with the stop on the next pass", () => {
			assert.deepEqual(calls, [
				"stop the view",
				"stop the VM",
				"stop the view",
				"stop the VM",
			]);
		});
	});

	describe("when the view stops answering", () => {
		beforeEach(async () => {
			await checkView();
		});

		it("starts no second probe while the first is out", async () => {
			monotonic += 5_000;
			await checkView();
			assert.equal(probes, 1);
		});

		it("leaves the VM running until the probe has hung for the timeout", async () => {
			monotonic += VIEW_PROBE_TIMEOUT_MS;
			await checkView();
			assert.deepEqual(calls, []);
		});

		it("takes no step in the host's clock for a hang", async () => {
			mock.timers.enable({ apis: ["Date"], now: Date.now() });
			mock.timers.setTime(Date.now() + HOUR_MS);
			await checkView();
			assert.deepEqual(calls, []);
		});

		describe("for longer than the timeout", () => {
			beforeEach(async () => {
				monotonic += VIEW_PROBE_TIMEOUT_MS + 1;
				await checkView();
			});

			it("kills the view and takes its mount off the mountpoint before it stops the VM", () => {
				assert.deepEqual(calls, [
					"kill the view",
					"stop the view",
					"stop the VM",
				]);
			});

			it("leaves the reason for the next session", async () => {
				assert.equal(
					await stopReason(),
					"playpen is stopping the VM: the masking view stopped responding\n",
				);
			});
		});

		describe("for longer than the timeout, with an unmount that fails at first", () => {
			beforeEach(async () => {
				unmountFailures = 1;
				monotonic += VIEW_PROBE_TIMEOUT_MS + 1;
				await checkView();
				await checkView();
			});

			it("tries the kill and the unmount again on the next pass, as well as the stop", () => {
				assert.deepEqual(calls, [
					"kill the view",
					"stop the view",
					"stop the VM",
					"kill the view",
					"stop the view",
					"stop the VM",
				]);
			});
		});

		describe("for longer than the timeout, with a stop that fails", () => {
			beforeEach(async () => {
				stopFails = true;
				monotonic += VIEW_PROBE_TIMEOUT_MS + 1;
				await checkView();
				await checkView();
			});

			it("tries the stop again, but kills the view only once", () => {
				assert.deepEqual(calls, [
					"kill the view",
					"stop the view",
					"stop the VM",
					"stop the VM",
				]);
			});
		});
	});
});

describe("superviseView()", () => {
	let running: boolean;
	let unsupervise: () => void;
	/** Settles when the supervisor stops the VM. */
	let vmStopped: Promise<void>;

	beforeEach(() => {
		running = true;
		alive = false;
		mock.timers.enable({ apis: ["setTimeout"] });
		let resolve = () => {};
		vmStopped = new Promise((settled) => {
			resolve = settled;
		});
		unsupervise = superviseView(SANDBOX, fakeView(), {
			running: async () => running,
			stop: async () => {
				calls.push("stop the VM");
				resolve();
			},
		});
	});

	afterEach(() => {
		unsupervise();
	});

	/** Lets a pass the timer started run to its end, short of any file I/O. */
	async function settle(): Promise<void> {
		for (let turn = 0; turn < 10; turn++) await setImmediate();
	}

	it("checks the view on its own timer, with nothing else calling it", async () => {
		mock.timers.tick(POLL_MS);
		await vmStopped;
		assert.deepEqual(calls, ["stop the view", "stop the VM"]);
	});

	it("stops the VM within the probe timeout and one poll of the probe starting, when the view hangs", async () => {
		alive = true;
		const probeStarts = POLL_MS;
		for (
			let now = POLL_MS;
			now <= probeStarts + VIEW_PROBE_TIMEOUT_MS + POLL_MS;
			now += POLL_MS
		) {
			monotonic = now;
			mock.timers.tick(POLL_MS);
			await settle();
		}
		await vmStopped;
		assert.equal(probes, 1);
		assert.deepEqual(calls, ["kill the view", "stop the view", "stop the VM"]);
	});

	it("leaves a view alone while the VM is not running", async () => {
		running = false;
		mock.timers.tick(POLL_MS);
		await settle();
		assert.deepEqual(calls, []);
	});

	it("checks nothing once it has ended", async () => {
		unsupervise();
		mock.timers.tick(POLL_MS);
		await settle();
		assert.deepEqual(calls, []);
	});
});
