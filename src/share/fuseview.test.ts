import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setTimeout } from "node:timers/promises";
import { isLive } from "../session/proc.ts";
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

/**
 * The fake mounts nothing, so it leaves a `mounted` file beside itself while
 * it would hold the mount, as connection 42. fusectl is never mounted here.
 */
mock.module("./mountinfo.ts", {
	// @ts-expect-error @types/node still types this as `namedExports`, which the
	// runtime has deprecated. Delete this line once the types catch up.
	exports: {
		async mountAt(path: string) {
			const marker = join(dirname(binary), "mounted");
			const held = await access(marker).then(
				() => true,
				() => false,
			);
			return held && path.endsWith("/mount") ? { minor: 42 } : undefined;
		},
	},
});

const { liveView, mountedView, startView, unrecordedView } = await import(
	"./fuseview.ts"
);
const { readViewRecord, viewPaths, writeViewRecord } = await import(
	"./view.ts"
);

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

/** `stat` on a view whose process died: its message only in the C locale. */
const STAT_FINDS_CONNECTION_GONE = `#!/bin/sh
if [ "$LC_ALL" = C ]; then
  echo "stat: cannot read file system information for '$2': Transport endpoint is not connected" >&2
else
  echo "stat: Dateisysteminformationen für '$2' können nicht gelesen werden: Der Transportendpunkt ist nicht verbunden" >&2
fi
exit 1
`;

/** `stat` on a view whose connection was aborted through fusectl. */
const STAT_FINDS_CONNECTION_ABORTED = `#!/bin/sh
echo "stat: cannot read file system information for '$2': Software caused connection abort" >&2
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

const STAT_IS_REFUSED = `#!/bin/sh
echo "stat: cannot read file system information for '$2': Permission denied" >&2
exit 1
`;

const SANDBOX = "project-0123abcd";

describe("fuseview", () => {
	let root: string;
	const saved = { xdg: process.env.XDG_DATA_HOME, path: process.env.PATH };

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "playpen-fuseview-"));
		process.env.XDG_DATA_HOME = join(root, "data");
		await mkdir(join(root, "bin"));
		await writeFile(join(root, "bin", "fusermount3"), FUSERMOUNT);
		await chmod(join(root, "bin", "fusermount3"), 0o755);
		process.env.PATH = `${join(root, "bin")}:${saved.path}`;
		mock.method(console, "error", () => {});
	});

	afterEach(async () => {
		process.env.XDG_DATA_HOME = saved.xdg;
		process.env.PATH = saved.path;
		mock.restoreAll();
		await rm(root, { recursive: true, force: true });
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
			beforeEach(async () => {
				await fake(SERVES);
				await writeFile(join(root, "mounted"), "");
			});

			it("first unmounts it lazily, and mounts even when that unmount fails", async () => {
				const view = await startView(SANDBOX, "/home/me/api", [".env"]);
				await view.stop();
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
				mock.timers.runAll();
			});

			// So a start that leaves it running fails the test rather than
			// hanging the run.
			afterEach(async () => {
				mock.timers.reset();
				const pid = Number(await readFile(join(root, "pid"), "utf8"));
				if (running(pid)) process.kill(pid, "SIGKILL");
			});

			it("rejects once its window is up", { timeout: 5_000 }, async () => {
				await assert.rejects(started, {
					message: "fuseview did not mount the view within 30s",
				});
			});

			it("kills it", { timeout: 5_000 }, async () => {
				await started.catch(() => {});
				const pid = Number(await readFile(join(root, "pid"), "utf8"));
				while (running(pid))
					await new Promise((resolve) => setImmediate(resolve));
			});

			it("records no view", { timeout: 5_000 }, async () => {
				await started.catch(() => {});
				assert.equal(await liveView(SANDBOX), undefined);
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

	describe("mountedView()", () => {
		describe("without a view ever started", () => {
			it("finds none", async () => {
				assert.equal(await mountedView(SANDBOX), undefined);
			});
		});

		describe("with a view that was stopped", () => {
			beforeEach(async () => {
				await fake(SERVES);
				await (await startView(SANDBOX, "/home/me/api", [".env"])).stop();
			});

			it("finds none", async () => {
				assert.equal(await mountedView(SANDBOX), undefined);
			});
		});

		describe("with a record a dead view left, beside a new view's mount", () => {
			beforeEach(async () => {
				await fake(SERVES);
				await mkdir(dirname(mountpoint()), { recursive: true });
				await writeFile(join(root, "mounted"), "");
				await writeViewRecord(SANDBOX, {
					pid: process.pid,
					start: "1",
					boot: "an earlier boot",
					masked: [".env"],
					connection: 7,
				});
			});

			it("finds none, since the mount holds another connection", async () => {
				assert.equal(await mountedView(SANDBOX), undefined);
			});
		});

		describe("with a view killed so that its mount is left behind", () => {
			beforeEach(async () => {
				await fake(SERVES);
				await startView(SANDBOX, "/home/me/api", [".env"]);
				const record = await readViewRecord(SANDBOX);
				process.kill(record?.pid ?? 0, "SIGKILL");
				await writeFile(join(root, "events"), "");
			});

			it("finds it, no longer running", async () => {
				const view = await mountedView(SANDBOX);
				assert.ok(view !== undefined, "no view was found");
				assert.equal(await view.alive(), false);
			});

			it("finds one whose stop unmounts what it left, lazily", async () => {
				await (await mountedView(SANDBOX))?.stop();
				assert.deepEqual(await events(), [`fusermount3 -u -z ${mountpoint()}`]);
			});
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

		it("answers true for a view that answers its stat", async () => {
			assert.equal(await view.probe(), true);
		});

		it("answers false for a view whose connection is gone, read in the C locale", async () => {
			await statSays(STAT_FINDS_CONNECTION_GONE);
			assert.equal(await view.probe(), false);
		});

		it("answers false for a view whose connection was aborted", async () => {
			await statSays(STAT_FINDS_CONNECTION_ABORTED);
			assert.equal(await view.probe(), false);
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

		it("rejects with stat's complaint when the stat fails for any other reason", async () => {
			await statSays(STAT_IS_REFUSED);
			await assert.rejects(view.probe(), /Permission denied/);
		});
	});

	describe("unrecordedView()", () => {
		/** A process whose argv is a fuseview's, serving `served`, until SIGTERM. */
		async function serving(served: string): Promise<ChildProcess> {
			const script = join(root, "serve.js");
			await writeFile(
				script,
				'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);',
			);
			const child = spawn(process.execPath, [script, served], {
				argv0: join(root, "fuseview-v3"),
			});
			await once(child, "spawn");
			return child;
		}

		/** As the fake does: the marker beside the binary is the mount. */
		async function mounted(): Promise<void> {
			await fake(SERVES);
			await mkdir(dirname(mountpoint()), { recursive: true });
			await writeFile(join(root, "mounted"), "");
		}

		describe("with nothing mounted and nothing serving", () => {
			it("finds none", async () => {
				assert.equal(await unrecordedView(SANDBOX), undefined);
			});
		});

		describe("with a fuseview serving another sandbox's mountpoint", () => {
			let other: ChildProcess;

			beforeEach(async () => {
				other = await serving(join(root, "elsewhere", "mount"));
			});

			afterEach(() => {
				other.kill("SIGKILL");
			});

			it("finds none", async () => {
				assert.equal(await unrecordedView(SANDBOX), undefined);
			});
		});

		describe("with a fuseview serving its mount, and a record another playpen wrote", () => {
			let server: ChildProcess;

			beforeEach(async () => {
				await mounted();
				server = await serving(mountpoint());
				await writeFile(viewPaths(SANDBOX).record, '{"pid": ');
			});

			afterEach(() => {
				server.kill("SIGKILL");
			});

			it("finds it running", async () => {
				assert.equal(await (await unrecordedView(SANDBOX))?.alive(), true);
			});

			it("finds one whose stop ends it", async () => {
				await (await unrecordedView(SANDBOX))?.stop();
				// Killed before its handler is in place, it has a signal, not a code.
				assert.notEqual(
					server.exitCode ?? server.signalCode,
					null,
					"the view is still running",
				);
			});

			it("finds one whose stop clears the record", async () => {
				await (await unrecordedView(SANDBOX))?.stop();
				assert.equal(await readViewRecord(SANDBOX), undefined);
			});
		});

		describe("with a mount left and nothing serving it", () => {
			beforeEach(async () => {
				await mounted();
				await writeFile(join(root, "events"), "");
			});

			it("finds it, not running", async () => {
				assert.equal(await (await unrecordedView(SANDBOX))?.alive(), false);
			});

			it("finds one whose stop unmounts it, lazily", async () => {
				await (await unrecordedView(SANDBOX))?.stop();
				assert.deepEqual(await events(), [`fusermount3 -u -z ${mountpoint()}`]);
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
