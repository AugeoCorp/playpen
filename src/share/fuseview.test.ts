import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { isLive } from "../session/proc.ts";
import { type TempDataHome, tempDataHome } from "../testing/tempdatahome.ts";
import type { View, ViewRecord } from "./view.ts";

/** The fake `fuseview` the module under test is handed in place of a build. */
let binary = "";

mock.module("./build.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		buildFuseview: async () => {},
		fuseviewBinary: async () => binary,
	},
});

const { liveView, startView } = await import("./fuseview.ts");
const { readViewRecord, writeViewRecord } = await import("./view.ts");

/** Records its arguments, says it is mounted, and unmounts on SIGTERM. */
const SERVES = `#!/bin/sh
echo "$@" > "$(dirname "$0")/args"
echo mount >> "$(dirname "$0")/events"
trap 'exit 0' TERM
echo ready
while :; do sleep 0.05; done
`;

/** Says it is mounted, then ignores SIGTERM, as a hung view does. */
const HANGS = `#!/bin/sh
trap '' TERM
echo ready
while :; do sleep 0.05; done
`;

/**
 * Records each lazy unmount, and fails as the real one does with nothing
 * mounted there.
 */
const FUSERMOUNT = `#!/bin/sh
echo "fusermount3 $*" >> "$(dirname "$0")/../events"
echo "fusermount3: entry not found" >&2
exit 1
`;

/** Records its pid and never says it is mounted. */
const NEVER_READY = `#!/bin/sh
echo $$ > "$(dirname "$0")/pid"
while :; do sleep 0.05; done
`;

const FAILS = `#!/bin/sh
echo "fuseview: cannot mount" >&2
exit 1
`;

const SANDBOX = "project-0123abcd";

describe("fuseview", () => {
	let home: TempDataHome;
	let root: string;
	const savedPath = process.env.PATH;

	beforeEach(async () => {
		home = await tempDataHome();
		root = home.root;
	});

	beforeEach(async () => {
		await mkdir(join(root, "bin"));
		await writeFile(join(root, "bin", "fusermount3"), FUSERMOUNT);
		await chmod(join(root, "bin", "fusermount3"), 0o755);
		process.env.PATH = `${join(root, "bin")}:${savedPath}`;
	});

	beforeEach(() => {
		mock.method(console, "error", () => {});
	});

	afterEach(async () => {
		process.env.PATH = savedPath;
		mock.restoreAll();
		await home.remove();
	});

	async function events(): Promise<string[]> {
		const log = await readFile(join(root, "events"), "utf8");
		return log.trim().split("\n");
	}

	async function fake(script: string): Promise<void> {
		binary = join(root, "fuseview");
		await writeFile(binary, script);
		await chmod(binary, 0o755);
	}

	function mountpoint(): string {
		return join(root, "data", "playpen", "share", SANDBOX, "mount");
	}

	describe("startView()", () => {
		describe("when fuseview mounts", () => {
			let view: View;

			beforeEach(async () => {
				await fake(SERVES);
				view = await startView(SANDBOX, "/home/me/api", [".env", "secrets"]);
			});

			afterEach(async () => {
				await view.stop();
			});

			it("returns the mountpoint as the view's path", () => {
				assert.equal(view.path, mountpoint());
			});

			it("hands fuseview the project, the mountpoint and the masks", async () => {
				const args = await readFile(join(root, "args"), "utf8");
				assert.equal(args, `/home/me/api ${mountpoint()} .env secrets\n`);
			});

			it("records the running view and its masks for a later helper", async () => {
				const running = await liveView(SANDBOX);
				assert.deepEqual(running?.masked, [".env", "secrets"]);
			});

			it("first unmounts whatever a killed view left at the mountpoint, and mounts even though nothing was there", async () => {
				assert.deepEqual(await events(), [
					`fusermount3 -u -z ${mountpoint()}`,
					"mount",
				]);
			});
		});

		describe("when fuseview exits before it is mounted", () => {
			beforeEach(async () => {
				await fake(FAILS);
			});

			it("rejects, saying it exited", async () => {
				await assert.rejects(startView(SANDBOX, "/home/me/api", [".env"]), {
					message: "fuseview exited 1 before the view was mounted",
				});
			});

			it("records no view", async () => {
				await startView(SANDBOX, "/home/me/api", [".env"]).catch(() => {});
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});

		describe("when fuseview never says it is mounted", () => {
			let started: Promise<View>;

			beforeEach(async () => {
				await fake(NEVER_READY);
				mock.timers.enable({ apis: ["setTimeout"] });
				started = startView(SANDBOX, "/home/me/api", [".env"]);
				started.catch(() => {});
				// The pid is written once fuseview runs, and its window is set by then.
				while (
					(await readFile(join(root, "pid"), "utf8").catch(() => "")) === ""
				)
					await new Promise((resolve) => setImmediate(resolve));
			});

			// So a start that leaves it running fails the test rather than
			// hanging the run.
			afterEach(async () => {
				mock.timers.reset();
				const pid = Number(await readFile(join(root, "pid"), "utf8"));
				if (running(pid)) process.kill(pid, "SIGKILL");
			});

			it("waits out its 30s window, then rejects", {
				timeout: 5_000,
			}, async () => {
				let settled = false;
				started.then(
					() => (settled = true),
					() => (settled = true),
				);
				mock.timers.tick(29_999);
				await new Promise((resolve) => setImmediate(resolve));
				assert.equal(settled, false, "settled before its window was up");
				mock.timers.tick(1);
				await assert.rejects(started, {
					message: "fuseview did not mount the view within 30s",
				});
			});

			describe("once its window is up", () => {
				beforeEach(
					async () => {
						mock.timers.tick(30_000);
						await started.catch(() => {});
					},
					{ timeout: 5_000 },
				);

				it("kills it", async () => {
					const pid = Number(await readFile(join(root, "pid"), "utf8"));
					const deadline = Date.now() + 2_000;
					while (running(pid) && Date.now() < deadline)
						await new Promise((resolve) => setImmediate(resolve));
					assert.equal(running(pid), false, `fuseview ${pid} still runs`);
				});

				it("records no view", async () => {
					assert.equal(await liveView(SANDBOX), undefined);
				});
			});
		});
	});

	describe("stop()", () => {
		let view: View;

		beforeEach(async () => {
			await fake(SERVES);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
		});

		it("ends the view's process", async () => {
			const record = await readViewRecord(SANDBOX);
			await view.stop();
			assert.ok(record !== undefined, "no view was recorded");
			assert.equal(await isLive(record), false);
		});

		it("forgets the view", async () => {
			await view.stop();
			assert.equal(await liveView(SANDBOX), undefined);
		});
	});

	describe("stop() of a view that ignores SIGTERM", () => {
		let view: View;
		let record: ViewRecord | undefined;

		beforeEach(async () => {
			await fake(HANGS);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
			record = await readViewRecord(SANDBOX);
			await writeFile(join(root, "events"), "");
		});

		beforeEach(() => {
			// Each reading of the clock is a second on, so the ten seconds a
			// view gets to unmount run out after ten polls.
			let now = 0;
			mock.method(Date, "now", () => {
				now += 1_000;
				return now;
			});
		});

		// So a stop() that leaves it running fails the test rather than hanging
		// the run, which waits for the view's stderr to close.
		afterEach(() => {
			try {
				if (record !== undefined) process.kill(record.pid, "SIGKILL");
			} catch {
				// Gone, as it should be.
			}
		});

		it("kills it once its time is up, and unmounts what it left behind", async () => {
			await view.stop();
			assert.ok(record !== undefined, "no view was recorded");
			assert.equal(await isLive(record), false, "the view is still running");
			assert.deepEqual(await events(), [`fusermount3 -u -z ${mountpoint()}`]);
		});
	});

	describe("liveView()", () => {
		describe("without a view ever started", () => {
			it("finds none", async () => {
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});

		describe("with a view recorded on an earlier boot", () => {
			beforeEach(async () => {
				await mkdir(dirname(mountpoint()), { recursive: true });
				await writeViewRecord(SANDBOX, {
					pid: process.pid,
					start: "1",
					boot: "an earlier boot",
					masked: [".env"],
				});
			});

			it("finds none", async () => {
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});
	});
});

/** Whether `pid` is still a process, zombies aside: signal 0 only checks. */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
