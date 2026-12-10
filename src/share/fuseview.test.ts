import assert from "node:assert/strict";
import * as fsReal from "node:fs/promises";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setTimeout } from "node:timers/promises";
import { isLive } from "../session/proc.ts";
import { type TempDataHome, tempDataHome } from "../testing/tempdatahome.ts";
import type { Mount } from "./mountinfo.ts";
import type { View, ViewRecord } from "./view.ts";

/** The fake `fuseview` the module under test is handed in place of a build. */
let binary = "";

mock.module("./build.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		buildFuseview: async () => {},
		fuseviewBinary: async () => binary,
		FUSEVIEW_VERSION: 7,
	},
});

/** What is mounted at fusectl's mountpoint: nothing, unless a test mounts it. */
let fusectl: Mount | undefined;

/** The connection the fake's mount holds while it is mounted. */
let connection = 42;

/**
 * The fake mounts nothing, so it leaves a `mounted` file beside itself while
 * it would hold the mount, as `connection`.
 */
mock.module("./mountinfo.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async mountAt(path: string) {
			if (path === FUSE_CONNECTIONS) return fusectl;
			const marker = join(dirname(binary), "mounted");
			const held = await access(marker).then(
				() => true,
				() => false,
			);
			return held && path.endsWith("/mount")
				? { minor: connection }
				: undefined;
		},
	},
});

/** Each file written under fusectl, in place of the real one. */
const fusectlWrites: string[] = [];

/** Whether a write under fusectl fails, as one to a connection gone does. */
let fusectlRefuses = false;

mock.module("node:fs/promises", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		...fsReal,
		async writeFile(...args: Parameters<typeof fsReal.writeFile>) {
			const [file] = args;
			if (typeof file !== "string" || !file.startsWith(FUSE_CONNECTIONS))
				return fsReal.writeFile(...args);
			fusectlWrites.push(file);
			if (fusectlRefuses)
				throw new Error(`ENOENT: no such file, open '${file}'`);
		},
	},
});

const { FUSE_CONNECTIONS, liveView, startView, unmountView } = await import(
	"./fuseview.ts"
);
const { readViewRecord, writeViewRecord } = await import("./view.ts");

/** Records its arguments, says it is mounted, and unmounts on SIGTERM. */
const SERVES = `#!/bin/sh
echo "$@" > "$(dirname "$0")/args"
echo mount >> "$(dirname "$0")/events"
touch "$(dirname "$0")/mounted"
trap 'rm "$(dirname "$0")/mounted"; exit 0' TERM
echo ready
while :; do sleep 0.05; done
`;

/** Says it is mounted without mounting anything. */
const LIES = `#!/bin/sh
echo ready
while :; do sleep 0.05; done
`;

/**
 * Says it is mounted, then ignores SIGTERM, as a hung view does. Killed, it
 * leaves its mount behind.
 */
const HANGS = `#!/bin/sh
touch "$(dirname "$0")/mounted"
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

/** `stat` on a hung view: it never returns. */
const STAT_HANGS = `#!/bin/sh
echo $$ > "$(dirname "$0")/../stat.pid"
exec sleep 60
`;

/** What keeps the event loop, and so this process, alive: children and their pipes. */
function processesAndPipesHeld(): number {
	return process
		.getActiveResourcesInfo()
		.filter((resource) => resource === "ProcessWrap" || resource === "PipeWrap")
		.length;
}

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

			it("records the view's FUSE connection, for aborting it", async () => {
				assert.equal((await readViewRecord(SANDBOX))?.connection, 42);
			});

			it("records the fuseview version it runs, for a later start to compare", async () => {
				assert.equal((await liveView(SANDBOX))?.version, 7);
			});
		});

		describe("when fuseview says ready with nothing mounted", () => {
			beforeEach(async () => {
				await fake(LIES);
			});

			it("rejects, naming the empty mountpoint", async () => {
				await assert.rejects(startView(SANDBOX, "/home/me/api", [".env"]), {
					message: `fuseview said ready, but nothing is mounted at ${mountpoint()}`,
				});
			});

			it("records no view", async () => {
				await startView(SANDBOX, "/home/me/api", [".env"]).catch(() => {});
				assert.equal(await liveView(SANDBOX), undefined);
			});
		});

		describe("over a mount a killed view left behind", () => {
			let view: View;

			beforeEach(async () => {
				await fake(SERVES);
				await writeFile(join(root, "mounted"), "");
			});

			afterEach(async () => {
				await view.stop();
			});

			it("first unmounts it lazily, and mounts even when that unmount fails", async () => {
				view = await startView(SANDBOX, "/home/me/api", [".env"]);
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

	describe("kill()", () => {
		let view: View;

		beforeEach(async () => {
			await fake(SERVES);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
		});

		describe("with the view stopped by SIGSTOP", () => {
			beforeEach(async () => {
				const record = await readViewRecord(SANDBOX);
				process.kill(record?.pid ?? 0, "SIGSTOP");
			});

			it("ends the view's process", async () => {
				await view.kill();
				assert.equal(await view.alive(), false);
			});

			describe("with fusectl mounted", () => {
				beforeEach(() => {
					fusectl = { minor: 0 };
				});

				afterEach(() => {
					fusectl = undefined;
					connection = 42;
					fusectlWrites.length = 0;
					fusectlRefuses = false;
				});

				it("aborts the connection its mount still holds", async () => {
					await view.kill();
					assert.deepEqual(fusectlWrites, [
						join(FUSE_CONNECTIONS, "42", "abort"),
					]);
				});

				describe("with another connection mounted at its mountpoint", () => {
					beforeEach(() => {
						connection = 43;
					});

					it("aborts no connection", async () => {
						await view.kill();
						assert.deepEqual(fusectlWrites, []);
					});
				});

				describe("when the abort cannot be written", () => {
					beforeEach(() => {
						fusectlRefuses = true;
					});

					// So a kill() that stops at the failed write fails the test rather
					// than hanging the run, which waits for the view's stderr to close.
					afterEach(async () => {
						const record = await readViewRecord(SANDBOX);
						try {
							if (record !== undefined) process.kill(record.pid, "SIGKILL");
						} catch {
							// Gone, as it should be.
						}
					});

					it("still ends the view's process", async () => {
						await view.kill();
						assert.equal(await view.alive(), false);
					});
				});
			});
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

	describe("probe()", () => {
		let view: View;

		beforeEach(async () => {
			await fake(SERVES);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
		});

		afterEach(async () => {
			await view.stop();
		});

		/** The pid the hanging `stat` wrote, once it runs. */
		async function statStarted(): Promise<number> {
			for (;;) {
				const pid = await readFile(join(root, "stat.pid"), "utf8").catch(
					() => "",
				);
				if (pid.endsWith("\n")) return Number(pid);
				await setTimeout(10);
			}
		}

		async function statSays(script: string): Promise<void> {
			await writeFile(join(root, "bin", "stat"), script);
			await chmod(join(root, "bin", "stat"), 0o755);
		}

		it("answers once the view answers its stat", async () => {
			await view.probe();
		});

		it("leaves nothing holding this process open while its stat hangs on the view", async () => {
			await statSays(STAT_HANGS);
			const before = processesAndPipesHeld();
			// Settled by the kill below, which is not what this asks about.
			const probing = view.probe().catch(() => {});
			const pid = await statStarted();
			try {
				assert.equal(processesAndPipesHeld(), before);
			} finally {
				process.kill(pid, "SIGKILL");
				await probing;
			}
		});
	});

	describe("unmountView()", () => {
		let view: View;

		beforeEach(async () => {
			await fake(SERVES);
			view = await startView(SANDBOX, "/home/me/api", [".env"]);
		});

		describe("with the view killed, its mount left behind", () => {
			beforeEach(async () => {
				await view.kill();
			});

			it("unmounts the mountpoint lazily", async () => {
				await unmountView(SANDBOX);
				assert.deepEqual(await events(), [
					"mount",
					`fusermount3 -u -z ${mountpoint()}`,
				]);
			});
		});

		describe("with the view stopped, nothing mounted", () => {
			beforeEach(async () => {
				await view.stop();
			});

			it("leaves the mountpoint alone", async () => {
				await unmountView(SANDBOX);
				assert.deepEqual(await events(), ["mount"]);
			});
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
					connection: 42,
					version: 7,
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
